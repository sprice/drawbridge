import type { PiiLabel } from "@nationaldesignstudio/rampart";

export interface EntitySpan {
  readonly end: number;
  readonly label: PiiLabel;
  readonly start: number;
}

export type ModelState = "cold" | "loading" | "ready" | "error";

type Routed<T> = T & { readonly target: "background" | "offscreen" };

export type WarmupRequest = Routed<{ readonly kind: "warmup" }>;
export type ScanRequest = Routed<{
  readonly kind: "scan";
  readonly text: string;
}>;
export type ProtectRequest = Routed<{
  readonly kind: "protect";
  readonly conversationId: string;
  readonly text: string;
}>;
export type RevealRequest = Routed<{
  readonly kind: "reveal";
  readonly conversationId: string;
  readonly texts: readonly string[];
}>;
export type StatusRequest = Routed<{ readonly kind: "status" }>;

export type DrawbridgeRequest =
  | WarmupRequest
  | ScanRequest
  | ProtectRequest
  | RevealRequest
  | StatusRequest;

export interface Failure {
  readonly error: string;
  readonly ok: false;
}

export type ScanResponse =
  | {
      readonly ok: true;
      readonly spans: readonly EntitySpan[];
      // The model state at scan time, so the UI can be honest about whether
      // contextual PII (names, addresses) was actually scanned.
      readonly model: ModelState;
    }
  | Failure;
export type ProtectResponse =
  | {
      readonly ok: true;
      readonly text: string;
      readonly placeholders: readonly string[];
      // True when the model was unavailable and only structured-PII heuristics
      // ran, so the caller can fail closed if the user asked to block on failure.
      readonly degraded: boolean;
    }
  | Failure;
export type RevealResponse =
  | { readonly ok: true; readonly texts: readonly string[] }
  | Failure;
export type StatusResponse =
  | {
      readonly ok: true;
      readonly model: ModelState;
      readonly device: "webgpu" | "wasm";
      readonly protectedCount: number;
    }
  | Failure;

export function isDrawbridgeRequest(
  value: unknown
): value is DrawbridgeRequest {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const target = (value as { target?: unknown }).target;
  return target === "background" || target === "offscreen";
}
