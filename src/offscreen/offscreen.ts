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

// The wasm runtime must come from inside the extension: MV3 forbids remote
// code, and the extension CSP would block ORT's default CDN fetch anyway.
const wasmBackend = env.backends.onnx.wasm;
if (wasmBackend) {
  wasmBackend.wasmPaths = chrome.runtime.getURL("ort/");
  // Extension pages are not cross-origin isolated, so no SharedArrayBuffer.
  wasmBackend.numThreads = 1;
}

const PROTECTED_COUNT_KEY = "protectedCount";

let modelState: ModelState = "cold";
let activeDevice: "webgpu" | "wasm" = "wasm";
let classifierPromise: Promise<TokenClassifier> | null = null;
const guards = new Map<string, Promise<ChatGuard>>();

function getClassifier(): Promise<TokenClassifier> {
  if (!classifierPromise) {
    modelState = "loading";
    classifierPromise = (async () => {
      const hasWebGpu = "gpu" in navigator;
      try {
        const classifier = await loadNerClassifier({
          device: hasWebGpu ? "webgpu" : "wasm",
        });
        activeDevice = hasWebGpu ? "webgpu" : "wasm";
        modelState = "ready";
        return classifier;
      } catch (error) {
        if (hasWebGpu) {
          const classifier = await loadNerClassifier({ device: "wasm" });
          activeDevice = "wasm";
          modelState = "ready";
          return classifier;
        }
        modelState = "error";
        throw error;
      }
    })();
    classifierPromise.catch(() => {
      modelState = "error";
      classifierPromise = null;
    });
  }
  return classifierPromise;
}

const nerDetector: NerDetector = async (text) =>
  detectNer(text, await getClassifier());

function guardFor(conversationId: string): Promise<ChatGuard> {
  let guard = guards.get(conversationId);
  if (!guard) {
    guard = createGuard({ ner: nerDetector });
    guards.set(conversationId, guard);
  }
  return guard;
}

async function scan(text: string): Promise<ScanResponse> {
  const heuristicSpans = detectHeuristics(text);
  let nerSpans: Span[] = [];
  try {
    nerSpans = await nerDetector(text);
  } catch {
    // Model still loading or unavailable: heuristic-only highlights are
    // better than none, and protect() at send time is the enforcement point.
  }
  const spans: EntitySpan[] = mergeSpans([...heuristicSpans, ...nerSpans])
    .filter((span) => shouldRedact(span.label))
    .map(({ start, end, label }) => ({ start, end, label }));
  return { ok: true, spans };
}

async function protect(
  conversationId: string,
  text: string
): Promise<ProtectResponse> {
  const guard = await guardFor(conversationId);
  const result = await guard.protect(text);
  if (result.placeholders.length > 0) {
    const stored = await chrome.storage.local.get(PROTECTED_COUNT_KEY);
    const current = (stored[PROTECTED_COUNT_KEY] as number | undefined) ?? 0;
    await chrome.storage.local.set({
      [PROTECTED_COUNT_KEY]: current + result.placeholders.length,
    });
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
    .catch((error) => sendResponse({ ok: false, error: String(error) }));
  return true;
});

// Kick off the model download/load as soon as the page exists, so install
// time is when the 14.7 MB download happens — not the user's first message.
getClassifier().catch(() => {
  // Surfaced through status(); the guard path retries on demand.
});
