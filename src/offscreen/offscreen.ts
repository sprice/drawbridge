import { env } from "@huggingface/transformers";
import {
  type ChatGuard,
  createGuard,
  detectHeuristics,
  detectNer,
  loadNerClassifier,
  mergeSpans,
  type NerDetector,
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

const PROTECTED_COUNT_KEY = "protectedCount";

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

// Resolves to [] when the model is unavailable rather than throwing, so
// guard.protect() still applies its synchronous heuristic layer (SSN, card,
// email, phone, IP). Enforcement degrades to structured-PII-only instead of
// blocking every send forever — matching what the popup reports on model
// error. Contextual PII (names, addresses) is missed while the model is down.
const nerDetector: NerDetector = async (text) => {
  try {
    return await detectNer(text, await getClassifier());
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
  return { ok: true, spans };
}

// Serialize the read-modify-write so concurrent protects (multiple tabs) don't
// clobber each other's increments.
let countUpdate: Promise<void> = Promise.resolve();

function bumpProtectedCount(delta: number): Promise<void> {
  countUpdate = countUpdate.then(async () => {
    const stored = await chrome.storage.local.get(PROTECTED_COUNT_KEY);
    const current = (stored[PROTECTED_COUNT_KEY] as number | undefined) ?? 0;
    await chrome.storage.local.set({ [PROTECTED_COUNT_KEY]: current + delta });
  });
  return countUpdate;
}

async function protect(
  conversationId: string,
  text: string
): Promise<ProtectResponse> {
  const guard = await guardFor(conversationId);
  const result = await guard.protect(text);
  if (result.placeholders.length > 0) {
    await bumpProtectedCount(result.placeholders.length);
  }
  return { ok: true, text: result.text, placeholders: result.placeholders };
}

async function reveal(
  conversationId: string,
  texts: readonly string[]
): Promise<RevealResponse> {
  const guard = await guardFor(conversationId);
  return { ok: true, texts: texts.map((text) => guard.reveal(text)) };
}

async function status(): Promise<StatusResponse> {
  const stored = await chrome.storage.local.get(PROTECTED_COUNT_KEY);
  return {
    ok: true,
    model: modelState,
    device: activeDevice,
    protectedCount: (stored[PROTECTED_COUNT_KEY] as number | undefined) ?? 0,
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
      return await status();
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
