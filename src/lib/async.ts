/**
 * Fire-and-forget for promises whose failures are surfaced elsewhere
 * (status polling, the chip, the popup) rather than thrown to the console.
 */
export function fireAndForget(promise: Promise<unknown>): void {
  promise.catch(() => {
    // Intentionally swallowed; see call sites.
  });
}
