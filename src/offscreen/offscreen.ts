import { env } from "@huggingface/transformers";
import {
  type ChatGuard,
  createGuard,
  detectHeuristics,
  detectNer,
  loadNerClassifier,
  mergeSpans,
  type NerDetector,
  type Span,
  shouldRedact,
  type TokenClassifier,
} from "@nationaldesignstudio/rampart";
import {
  type DrawbridgeRequest,
  type EntitySpan,
  isDrawbridgeRequest,
  type ModelState,
  type ProtectResponse,
  type RevealResponse,
  type ScanResponse,
  type StatusResponse,
} from "../lib/messages";

const LOG = "[Drawbridge offscreen]";
// Surface crashes/async errors in the offscreen console; without this a model
// or ORT failure is invisible and looks like an unreachable host.
addEventListener("error", (event) => {
  console.error(LOG, "uncaught error:", event.message, event.error);
});
addEventListener("unhandledrejection", (event) => {
  console.error(LOG, "unhandled rejection:", event.reason);
});
console.info(LOG, "booted");

// The wasm runtime must come from inside the extension: MV3 forbids remote
// code, and the extension CSP would block ORT's default CDN fetch anyway.
const wasmBackend = env.backends.onnx.wasm;
if (wasmBackend) {
  wasmBackend.wasmPaths = chrome.runtime.getURL("ort/");
  // Extension pages are not cross-origin isolated, so no SharedArrayBuffer.
  wasmBackend.numThreads = 1;
}

// After a load failure, wait this long before trying again, so a down model
// (offline, HF blocked) doesn't trigger a fresh pipeline load on every
// debounced scan keystroke.
const RETRY_COOLDOWN_MS = 30_000;

let modelState: ModelState = "cold";
let activeDevice: "webgpu" | "wasm" = "wasm";
let classifierPromise: Promise<TokenClassifier> | null = null;
let lastFailAt = 0;
const guards = new Map<string, Promise<ChatGuard>>();

function getClassifier(): Promise<TokenClassifier> {
  if (!classifierPromise) {
    if (modelState === "error" && Date.now() - lastFailAt < RETRY_COOLDOWN_MS) {
      return Promise.reject(new Error("model unavailable (cooling down)"));
    }
    modelState = "loading";
    classifierPromise = (async () => {
      const hasWebGpu = "gpu" in navigator;
      console.info(
        LOG,
        `loading model (device=${hasWebGpu ? "webgpu" : "wasm"})`
      );
      try {
        const classifier = await loadNerClassifier({
          device: hasWebGpu ? "webgpu" : "wasm",
        });
        activeDevice = hasWebGpu ? "webgpu" : "wasm";
        modelState = "ready";
        console.info(LOG, `model ready (device=${activeDevice})`);
        return classifier;
      } catch (error) {
        if (hasWebGpu) {
          console.warn(LOG, "webgpu load failed, falling back to wasm:", error);
          const classifier = await loadNerClassifier({ device: "wasm" });
          activeDevice = "wasm";
          modelState = "ready";
          console.info(LOG, "model ready (device=wasm, fallback)");
          return classifier;
        }
        throw error;
      }
    })();
    classifierPromise.catch((error) => {
      console.error(LOG, "model load failed:", error);
      modelState = "error";
      lastFailAt = Date.now();
      classifierPromise = null;
    });
  }
  return classifierPromise;
}

const WHITESPACE = new Set([" ", "\t", "\r", "\n"]);

// A single PII entity should not span a hard line break. The model sometimes
// over-captures across a newline — e.g. "Price\nYour" as one surname — which
// then redacts the following word and corrupts the sentence. Trim each span at
// its first newline, dropping any trailing whitespace, so only the real
// on-line entity remains.
function trimSpansAtNewline(text: string, spans: readonly Span[]): Span[] {
  const trimmed: Span[] = [];
  for (const span of spans) {
    const newlineOffset = text.slice(span.start, span.end).indexOf("\n");
    if (newlineOffset === -1) {
      trimmed.push(span);
      continue;
    }
    let end = span.start + newlineOffset;
    while (end > span.start && WHITESPACE.has(text.charAt(end - 1))) {
      end -= 1;
    }
    if (end > span.start) {
      trimmed.push({ ...span, end, text: text.slice(span.start, end) });
    }
  }
  return trimmed;
}

// Resolves to [] when the model is unavailable rather than throwing, so
// guard.protect() still applies its synchronous heuristic layer (SSN, card,
// email, IP, URL — NOT phone, which is model-only). Enforcement degrades to
// structured-PII-only; callers see `degraded`/`model` and can fail closed.
// Contextual PII (names, addresses, phone) is missed while the model is down.
const nerDetector: NerDetector = async (text) => {
  try {
    return trimSpansAtNewline(
      text,
      await detectNer(text, await getClassifier())
    );
  } catch {
    return [];
  }
};

function guardFor(conversationId: string): Promise<ChatGuard> {
  let guard = guards.get(conversationId);
  if (!guard) {
    guard = createGuard({ ner: nerDetector });
    guards.set(conversationId, guard);
  }
  return guard;
}

async function scan(text: string): Promise<ScanResponse> {
  const [heuristicSpans, nerSpans] = await Promise.all([
    Promise.resolve(detectHeuristics(text)),
    nerDetector(text),
  ]);
  const spans: EntitySpan[] = mergeSpans([...heuristicSpans, ...nerSpans])
    .filter((span) => shouldRedact(span.label))
    .map(({ start, end, label }) => ({ start, end, label }));
  return { ok: true, spans, model: modelState };
}

async function protect(
  conversationId: string,
  text: string
): Promise<ProtectResponse> {
  const guard = await guardFor(conversationId);
  const result = await guard.protect(text);
  // guard.protect awaits the classifier, so by now the model is "ready" or has
  // settled to "error"; anything but ready means only heuristics ran.
  return {
    ok: true,
    text: result.text,
    placeholders: result.placeholders,
    degraded: modelState !== "ready",
  };
}

async function reveal(
  conversationId: string,
  texts: readonly string[]
): Promise<RevealResponse> {
  const guard = await guardFor(conversationId);
  return { ok: true, texts: texts.map((text) => guard.reveal(text)) };
}

// Offscreen documents only get chrome.runtime, not chrome.storage, so the
// persisted counter lives in the background service worker; it fills in the
// real value. This just reports model state.
function status(): StatusResponse {
  return {
    ok: true,
    model: modelState,
    device: activeDevice,
    protectedCount: 0,
  };
}

async function handle(request: DrawbridgeRequest): Promise<unknown> {
  switch (request.kind) {
    case "warmup":
      await getClassifier();
      return { ok: true };
    case "scan":
      return await scan(request.text);
    case "protect":
      return await protect(request.conversationId, request.text);
    case "reveal":
      return await reveal(request.conversationId, request.texts);
    case "status":
      return status();
    default:
      return { ok: false, error: "unknown request kind" };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!isDrawbridgeRequest(message) || message.target !== "offscreen") {
    return false;
  }
  handle(message)
    .then(sendResponse)
    .catch((error) => {
      console.error(LOG, `handler failed (kind=${message.kind}):`, error);
      sendResponse({ ok: false, error: String(error) });
    });
  return true;
});

// Kick off the model download/load as soon as the page exists, so install
// time is when the 14.7 MB download happens — not the user's first message.
getClassifier().catch(() => {
  // Surfaced through status(); the guard path retries on demand.
});
