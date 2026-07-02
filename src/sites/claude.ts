import type { ProtectDecision, SiteAdapter } from "./types";

// claude.ai specifics: the composer is a ProseMirror contenteditable, and
// outbound messages are POSTs to the completion endpoints with the user's
// text in a `prompt` field. Conversations are UUIDs in both the page URL
// and the API path.

const COMPLETION_PATTERN =
  /\/api\/organizations\/[^/]+\/chat_conversations\/([^/]+)\/(completion|retry_completion)/;
const CONVERSATION_PATTERN = /\/chat\/([0-9a-f-]{8,})/;

function protectDecision(
  url: string,
  bodyText: string | null
): ProtectDecision {
  const match = COMPLETION_PATTERN.exec(url);
  if (!match) {
    // Not a message endpoint after all; nothing to protect.
    return { kind: "skip" };
  }
  const isRetry = match[2] === "retry_completion";
  if (bodyText === null) {
    return { kind: "unprotectable", reason: "request body could not be read" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { kind: "unprotectable", reason: "request body is not JSON" };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { kind: "unprotectable", reason: "unexpected request body shape" };
  }
  const record = parsed as Record<string, unknown>;
  const prompt = record.prompt;
  if (typeof prompt === "string" && prompt.length > 0) {
    return {
      kind: "protect",
      target: {
        conversationId: match[1] ?? "unknown",
        prompt,
        buildBody: (protectedPrompt) =>
          JSON.stringify({ ...record, prompt: protectedPrompt }),
      },
    };
  }
  // A retry re-runs an already-protected message and legitimately carries no
  // new prompt. The primary completion endpoint must carry one; its absence
  // means claude.ai changed the body shape and we can no longer protect it.
  return isRetry
    ? { kind: "skip" }
    : { kind: "unprotectable", reason: "no prompt field in completion body" };
}

export const claudeAdapter: SiteAdapter = {
  id: "claude",
  label: "claude.ai",
  matches: (host) => host === "claude.ai" || host.endsWith(".claude.ai"),
  findComposer: () =>
    document.querySelector<HTMLElement>(
      'div.ProseMirror[contenteditable="true"]'
    ) ?? document.querySelector<HTMLElement>('[contenteditable="true"]'),
  conversationId: (pathname) =>
    CONVERSATION_PATTERN.exec(pathname)?.[1] ?? null,
  isProtectedEndpoint: (url, method) =>
    method === "POST" && COMPLETION_PATTERN.test(url),
  // Keep placeholder tokens visible in the user's own message bubbles so the
  // redaction is visible; assistant replies are still revealed.
  keepTokensSelector: '[data-testid="user-message"]',
  protectDecision,
};
