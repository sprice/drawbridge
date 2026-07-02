import { fireAndForget } from "./lib/async";
import { type DrawbridgeRequest, isDrawbridgeRequest } from "./lib/messages";

const OFFSCREEN_URL = "offscreen.html";
const OFFSCREEN_RETRY_MS = 150;
const OFFSCREEN_MAX_TRIES = 20;
const PROTECTED_COUNT_KEY = "protectedCount";

async function ensureOffscreen(): Promise<void> {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
  });
  if (contexts.length > 0) {
    return;
  }
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.WORKERS],
      justification:
        "Hosts the on-device PII model (Rampart) so text can be scrubbed before it leaves the machine.",
    });
  } catch (error) {
    // A concurrent caller can win the race; a duplicate-document error means
    // the offscreen page exists, which is the state we wanted.
    if (!String(error).includes("single offscreen")) {
      throw error;
    }
  }
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

async function recreateOffscreen(): Promise<void> {
  // A crashed offscreen document is still reported by getContexts, so close it
  // explicitly before recreating; otherwise ensureOffscreen sees it and skips.
  await chrome.offscreen.closeDocument().catch(() => {
    // No document to close is fine.
  });
  await ensureOffscreen();
}

/**
 * Forward a message to the offscreen document. Two failure modes are handled:
 *  - Boot race: `getContexts` reports the document as soon as it is created,
 *    before its `onMessage` listener is registered (the module is 1.4 MB and
 *    evaluates asynchronously), so an early send rejects with "Receiving end
 *    does not exist". Retry until the listener is up.
 *  - Zombie: if the document crashed (e.g. a WASM/WebGPU fault during
 *    inference) it stays unreachable across retries; recreate it once.
 */
async function sendToOffscreen(
  message: object,
  allowRecreate = true
): Promise<unknown> {
  await ensureOffscreen();
  let lastError: unknown;
  for (let attempt = 0; attempt < OFFSCREEN_MAX_TRIES; attempt += 1) {
    try {
      return await chrome.runtime.sendMessage({
        ...message,
        target: "offscreen",
      });
    } catch (error) {
      lastError = error;
      if (
        attempt < OFFSCREEN_MAX_TRIES - 1 &&
        String(error).includes("Receiving end does not exist")
      ) {
        await delay(OFFSCREEN_RETRY_MS);
        continue;
      }
      break;
    }
  }
  if (allowRecreate) {
    console.warn("[Drawbridge] offscreen unreachable, recreating:", lastError);
    await recreateOffscreen();
    return await sendToOffscreen(message, false);
  }
  throw lastError ?? new Error("offscreen document did not become ready");
}

async function warmup(): Promise<void> {
  await sendToOffscreen({ kind: "warmup" }).catch(() => {
    // The offscreen page also warms itself on load; a transient failure here
    // is recovered by the on-demand path.
  });
}

/**
 * Inject the content scripts into supported-site tabs that are already open.
 * Chrome does not auto-inject on install or update, so without this a tab open
 * at install time is unprotected (and after an update its old content script
 * is orphaned) until the user manually reloads.
 */
async function injectIntoOpenTabs(): Promise<void> {
  const scripts = chrome.runtime.getManifest().content_scripts ?? [];
  for (const script of scripts) {
    const matches = script.matches ?? [];
    if (matches.length === 0) {
      continue;
    }
    const tabs = await chrome.tabs.query({ url: matches }).catch(() => []);
    for (const tab of tabs) {
      if (tab.id === undefined) {
        continue;
      }
      const world =
        (script as { world?: string }).world === "MAIN" ? "MAIN" : "ISOLATED";
      await chrome.scripting
        .executeScript({
          target: { tabId: tab.id },
          files: script.js ?? [],
          world,
          injectImmediately: true,
        })
        .catch(() => {
          // Discarded tabs, chrome:// pages, etc. are not injectable; skip.
        });
    }
  }
}

chrome.runtime.onInstalled.addListener(() => {
  fireAndForget(warmup());
  fireAndForget(injectIntoOpenTabs());
});

chrome.runtime.onStartup.addListener(() => {
  fireAndForget(warmup());
});

// The persisted "items protected" counter lives here, not in the offscreen
// document, because offscreen documents only get chrome.runtime — not
// chrome.storage. Serialize the read-modify-write so concurrent protects
// don't clobber each other's increments within one worker lifetime.
let countUpdate: Promise<void> = Promise.resolve();

async function getProtectedCount(): Promise<number> {
  const stored = await chrome.storage.local.get(PROTECTED_COUNT_KEY);
  return (stored[PROTECTED_COUNT_KEY] as number | undefined) ?? 0;
}

function bumpProtectedCount(delta: number): Promise<void> {
  countUpdate = countUpdate.then(async () => {
    const current = await getProtectedCount();
    await chrome.storage.local.set({ [PROTECTED_COUNT_KEY]: current + delta });
  });
  return countUpdate;
}

async function handleRequest(message: DrawbridgeRequest): Promise<unknown> {
  const response = await sendToOffscreen(message);
  if (typeof response !== "object" || response === null) {
    return response;
  }
  const result = response as { ok?: boolean; placeholders?: unknown };
  if (message.kind === "status" && result.ok === true) {
    return { ...result, protectedCount: await getProtectedCount() };
  }
  if (
    message.kind === "protect" &&
    result.ok === true &&
    Array.isArray(result.placeholders) &&
    result.placeholders.length > 0
  ) {
    await bumpProtectedCount(result.placeholders.length);
  }
  return response;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!isDrawbridgeRequest(message) || message.target !== "background") {
    return false;
  }
  fireAndForget(
    (async () => {
      try {
        sendResponse(await handleRequest(message));
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
    })()
  );
  return true;
});
