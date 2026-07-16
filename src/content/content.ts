import { fireAndForget } from "../lib/async";
import type { ProtectResponse, ScanResponse } from "../lib/messages";
import {
  DEFAULT_SETTINGS,
  loadSettings,
  onSettingsChanged,
  type Settings,
} from "../lib/settings";
import { adapterForHost } from "../sites";
import type { ChipPlacement } from "../sites/types";
import {
  CONTENT_SOURCE,
  type ContentToPage,
  PAGE_SOURCE,
  type PageToContent,
} from "./bridge";
import {
  type ExtractedText,
  extractComposerText,
  rectsForSpan,
} from "./composer";
import {
  clearHighlights,
  renderHighlights,
  setChip,
  showBanner,
} from "./overlay";
import {
  noteProtected,
  setRevealOwnMessages,
  startRevealObserver,
} from "./reveal";

const SCAN_DEBOUNCE_MS = 300;
const COMPOSER_POLL_MS = 1000;

const adapter = adapterForHost(window.location.host);

let settings: Settings = DEFAULT_SETTINGS;
let composer: HTMLElement | null = null;
let lastSpans: ScanResponse & { ok: true } = {
  ok: true,
  spans: [],
  model: "cold",
};
// The exact composer text `lastSpans` was computed against; highlights are
// only drawn when the current text still matches, so span offsets never land
// on characters the user typed after the scan.
let lastScannedText = "";
let scanFailed = false;
// Monotonic id so a slower earlier scan can't stomp a newer result.
let scanSeq = 0;
let scanTimer: ReturnType<typeof setTimeout> | undefined;
let repositionQueued = false;
// Some sites assign a permanent conversation ID only after the first send.
// Until that SPA navigation lands, reveal/mask uses the provisional request
// key. Once the real ID appears, register it in both isolated and MAIN worlds
// so future sends keep using the same placeholder table.
let pendingConversationAlias: string | null = null;

function getChipPlacement(): ChipPlacement | null {
  if (!composer?.isConnected) {
    return null;
  }
  const placement = adapter?.chipPlacement?.(composer);
  if (placement) {
    return placement;
  }
  const rect = composer.getBoundingClientRect();
  return { bottom: rect.top - 28, right: rect.right };
}

function getConversationId(): string | null {
  const conversationId =
    adapter?.conversationId(window.location.pathname) ?? null;
  if (
    conversationId &&
    pendingConversationAlias &&
    adapter?.registerConversationAlias
  ) {
    const provisionalId = pendingConversationAlias;
    pendingConversationAlias = null;
    adapter.registerConversationAlias(provisionalId, conversationId);
    postToPage({
      source: CONTENT_SOURCE,
      kind: "conversation-alias",
      conversationId: provisionalId,
      siteConversationId: conversationId,
    });
    return provisionalId;
  }
  return conversationId ?? pendingConversationAlias;
}

function postToPage(message: ContentToPage): void {
  window.postMessage(message, window.location.origin);
}

function pushSettings(): void {
  postToPage({ source: CONTENT_SOURCE, kind: "settings", settings });
}

function paint(extracted: ExtractedText): void {
  const anchor = getChipPlacement();
  if (!(settings.enabled && anchor)) {
    clearHighlights();
    setChip(settings.enabled ? { kind: "hidden" } : { kind: "off" }, anchor);
    return;
  }
  if (extracted.text.trim().length === 0) {
    clearHighlights();
    setChip({ kind: "hidden" }, anchor);
    return;
  }
  if (scanFailed) {
    clearHighlights();
    setChip({ kind: "error" }, anchor);
    return;
  }
  // Only draw highlights while the scanned text is still current; a pending
  // scan repaints once the user stops typing.
  if (extracted.text === lastScannedText) {
    const rects = lastSpans.spans.flatMap((span) =>
      rectsForSpan(extracted, span)
    );
    renderHighlights(rects);
  } else {
    clearHighlights();
  }
  // Be honest about model state: never claim "no PII detected" when contextual
  // PII (names, addresses) wasn't actually scanned.
  if (lastSpans.model === "error") {
    setChip({ kind: "limited" }, anchor);
    return;
  }
  if (lastSpans.model !== "ready") {
    setChip({ kind: "loading" }, anchor);
    return;
  }
  setChip(
    lastSpans.spans.length > 0
      ? { kind: "found", count: lastSpans.spans.length }
      : { kind: "clean" },
    anchor
  );
}

async function runScan(): Promise<void> {
  if (!composer?.isConnected) {
    return;
  }
  const extracted = extractComposerText(composer);
  if (!settings.enabled || extracted.text.trim().length === 0) {
    lastSpans = { ok: true, spans: [], model: lastSpans.model };
    lastScannedText = extracted.text;
    scanFailed = false;
    paint(extracted);
    return;
  }
  scanSeq += 1;
  const seq = scanSeq;
  const response = (await chrome.runtime
    .sendMessage({ target: "background", kind: "scan", text: extracted.text })
    .catch(() => null)) as ScanResponse | null;
  // Drop this result if the composer went away or a newer scan superseded it.
  if (!composer?.isConnected || seq !== scanSeq) {
    return;
  }
  if (response?.ok) {
    lastSpans = response;
    lastScannedText = extracted.text;
    scanFailed = false;
  } else {
    lastSpans = { ok: true, spans: [], model: lastSpans.model };
    scanFailed = true;
  }
  paint(extractComposerText(composer));
}

function scheduleScan(): void {
  clearTimeout(scanTimer);
  scanTimer = setTimeout(() => {
    fireAndForget(runScan());
  }, SCAN_DEBOUNCE_MS);
}

function reposition(): void {
  if (repositionQueued) {
    return;
  }
  repositionQueued = true;
  requestAnimationFrame(() => {
    repositionQueued = false;
    if (composer?.isConnected) {
      paint(extractComposerText(composer));
    }
  });
}

function observeThemeChanges(): void {
  const observer = new MutationObserver(reposition);
  const options: MutationObserverInit = {
    attributes: true,
    attributeFilter: ["class", "data-theme", "style"],
  };
  observer.observe(document.documentElement, options);
  observer.observe(document.body, options);
}

function attachComposer(): void {
  // The composer unmounts on navigation to a composer-less view; clear our UI
  // so a stale chip doesn't float where the composer used to be.
  if (composer && !composer.isConnected) {
    composer = null;
    clearHighlights();
    setChip({ kind: "hidden" }, null);
  }
  const found = adapter?.findComposer() ?? null;
  if (found === composer || !found) {
    return;
  }
  composer = found;
  lastScannedText = "";
  scanFailed = false;
  composer.addEventListener("input", scheduleScan);
  fireAndForget(runScan());
}

// Reconcile the UI with the composer's current text on a timer. Input events
// are the fast path, but if one is missed (or claude.ai mutates the composer
// without one), this makes an emptied composer clear its highlights/chip and a
// changed composer re-scan, so state never gets stuck.
function reconcile(): void {
  if (!composer?.isConnected) {
    return;
  }
  const { text } = extractComposerText(composer);
  if (text.trim().length === 0) {
    if (lastSpans.spans.length > 0 || scanFailed || lastScannedText !== "") {
      lastSpans = { ok: true, spans: [], model: lastSpans.model };
      lastScannedText = "";
      scanFailed = false;
      paint({ text: "", segments: [] });
    }
    return;
  }
  if (text !== lastScannedText) {
    scheduleScan();
  }
}

function pollTick(): void {
  attachComposer();
  reconcile();
}

function relayProtectRequests(): void {
  window.addEventListener("message", (event) => {
    if (event.source !== window) {
      return;
    }
    const data = event.data as PageToContent | undefined;
    if (data?.source !== PAGE_SOURCE) {
      return;
    }
    if (data.kind === "blocked") {
      showBanner(
        "Drawbridge blocked this message: the PII scan did not complete. " +
          "Check the Drawbridge popup for model status, or disable blocking there."
      );
      setChip({ kind: "error" }, getChipPlacement());
      return;
    }
    if (data.kind !== "protect") {
      return;
    }
    if (
      adapter?.registerConversationAlias &&
      adapter.conversationId(window.location.pathname) === null
    ) {
      pendingConversationAlias = data.conversationId;
    }
    fireAndForget(
      (async () => {
        let response: ProtectResponse;
        try {
          response = (await chrome.runtime.sendMessage({
            target: "background",
            kind: "protect",
            conversationId: data.conversationId,
            text: data.text,
          })) as ProtectResponse;
        } catch (error) {
          const message = String(error);
          // After an extension update/reload the old MAIN-world guard is still
          // patched but this content script is orphaned; tell the user to
          // reload rather than let the send hang until the guard times out.
          if (message.includes("context invalidated")) {
            showBanner(
              "Drawbridge was updated — reload this tab to keep protecting messages."
            );
          }
          response = { ok: false, error: message };
        }
        if (response.ok) {
          // Mask the user's own rendered message so the real values they typed
          // are replaced by tokens before (and after) claude.ai reconciles it.
          noteProtected(data.conversationId, data.text, response.text);
        }
        postToPage({
          source: CONTENT_SOURCE,
          kind: "protect-result",
          id: data.id,
          ok: response.ok,
          text: response.ok ? response.text : undefined,
          error: response.ok ? undefined : response.error,
          degraded: response.ok ? response.degraded : undefined,
        });
      })()
    );
  });
}

async function init(): Promise<void> {
  if (!adapter) {
    return;
  }
  settings = await loadSettings();
  setRevealOwnMessages(settings.revealOwnMessages);
  pushSettings();
  onSettingsChanged((next) => {
    settings = next;
    setRevealOwnMessages(next.revealOwnMessages);
    pushSettings();
    fireAndForget(runScan());
  });

  relayProtectRequests();
  startRevealObserver(getConversationId, adapter.keepTokensSelector);

  attachComposer();
  setInterval(pollTick, COMPOSER_POLL_MS);
  window.addEventListener("scroll", reposition, true);
  window.addEventListener("resize", reposition);
  observeThemeChanges();

  // Warm the model as soon as the user is on a supported site so the first
  // send never waits for a cold load. Fire-and-forget: the composer UI must
  // not wait on the model download, and the popup reports load status.
  fireAndForget(
    (async () => {
      await chrome.runtime.sendMessage({
        target: "background",
        kind: "warmup",
      });
    })()
  );
}

fireAndForget(init());
