import type { ProtectTarget, SiteAdapter } from "./types";

// claude.ai specifics: the composer is a ProseMirror contenteditable, and
// outbound messages are POSTs to the completion endpoints with the user's
// text in a `prompt` field. Conversations are UUIDs in both the page URL
// and the API path.

const COMPLETION_PATTERN =
  /\/api\/organizations\/[^/]+\/chat_conversations\/([^/]+)\/(?:completion|retry_completion)/;
const CONVERSATION_PATTERN = /\/chat\/([0-9a-f-]{8,})/;

function protectTarget(url: string, bodyText: string): ProtectTarget | null {
  const match = COMPLETION_PATTERN.exec(url);
  if (!match) {
    return null;
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    return null;
  }
  const prompt = parsed.prompt;
  if (typeof prompt !== "string" || prompt.length === 0) {
    return null;
  }
  return {
    conversationId: match[1] ?? "unknown",
    prompt,
    buildBody: (protectedPrompt) =>
      JSON.stringify({ ...parsed, prompt: protectedPrompt }),
  };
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
  protectTarget,
};
