import { fireAndForget } from "./lib/async";
import { isDrawbridgeRequest } from "./lib/messages";

const OFFSCREEN_URL = "offscreen.html";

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

async function warmup(): Promise<void> {
  await ensureOffscreen();
  await chrome.runtime
    .sendMessage({ target: "offscreen", kind: "warmup" })
    .catch(() => {
      // The offscreen page may still be booting; it warms itself on load.
    });
}

chrome.runtime.onInstalled.addListener(() => {
  fireAndForget(warmup());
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
        await ensureOffscreen();
        const response = await chrome.runtime.sendMessage({
          ...message,
          target: "offscreen",
        });
        sendResponse(response);
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
    })()
  );
  return true;
});
