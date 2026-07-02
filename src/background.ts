import { fireAndForget } from "./lib/async";
import { isDrawbridgeRequest } from "./lib/messages";

const OFFSCREEN_URL = "offscreen.html";
const OFFSCREEN_RETRY_MS = 150;
const OFFSCREEN_MAX_TRIES = 20;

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

/**
 * Forward a message to the offscreen document. `getContexts` reports the
 * document as soon as it is created, before its `onMessage` listener is
 * registered (the module is 1.4 MB and evaluates asynchronously), so a send
 * in that window rejects with "Receiving end does not exist". Retry until the
 * listener is up rather than surfacing a spurious failure.
 */
async function sendToOffscreen(message: object): Promise<unknown> {
  await ensureOffscreen();
  for (let attempt = 0; attempt < OFFSCREEN_MAX_TRIES; attempt += 1) {
    try {
      return await chrome.runtime.sendMessage({
        ...message,
        target: "offscreen",
      });
    } catch (error) {
      if (
        attempt < OFFSCREEN_MAX_TRIES - 1 &&
        String(error).includes("Receiving end does not exist")
      ) {
        await delay(OFFSCREEN_RETRY_MS);
        continue;
      }
      throw error;
    }
  }
  throw new Error("offscreen document did not become ready");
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

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!isDrawbridgeRequest(message) || message.target !== "background") {
    return false;
  }
  fireAndForget(
    (async () => {
      try {
        sendResponse(await sendToOffscreen(message));
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
    })()
  );
  return true;
});
