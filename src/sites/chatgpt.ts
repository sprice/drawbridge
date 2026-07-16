import type { ProtectDecision, SiteAdapter } from "./types";

// chatgpt.com specifics: the composer is a ProseMirror contenteditable and
// rendered turns expose their author through data-message-author-role. Text
// sends use the conversation endpoint (currently /backend-api/f/conversation)
// with user messages in messages[].content.parts[]. The /prepare companion is
// guarded too: it normally carries metadata only, but if it ever starts
// carrying message text, that copy must be protected as well.

const CONVERSATION_PATTERN = /(?:^|\/)c\/([a-z0-9_-]{8,})(?:\/|$)/i;
const PART_SEPARATOR = "\n\uE000DRAWBRIDGE_PART\uE001\n";

type EndpointKind = "conversation" | "prepare";

interface TextPart {
  readonly messageIndex: number;
  readonly partIndex: number;
  readonly text: string;
}

type ParsedConversationBody =
  | ProtectDecision
  | {
      readonly kind: "parsed";
      readonly messages: readonly unknown[];
      readonly parts: readonly TextPart[];
      readonly record: Record<string, unknown>;
    };

function conversationIdFromPath(pathname: string): string | null {
  return CONVERSATION_PATTERN.exec(pathname)?.[1] ?? null;
}

function endpointKind(url: string): EndpointKind | null {
  let pathname: string;
  try {
    pathname = new URL(url, "https://chatgpt.com").pathname;
  } catch {
    return null;
  }
  if (
    pathname === "/backend-api/conversation" ||
    pathname === "/backend-api/f/conversation"
  ) {
    return "conversation";
  }
  if (
    pathname === "/backend-api/conversation/prepare" ||
    pathname === "/backend-api/f/conversation/prepare"
  ) {
    return "prepare";
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function userTextParts(
  messages: readonly unknown[]
):
  | { readonly kind: "parts"; readonly parts: readonly TextPart[] }
  | { readonly kind: "skip" }
  | { readonly kind: "unprotectable"; readonly reason: string } {
  const parts: TextPart[] = [];
  let sawUserMessage = false;

  messages.forEach((messageValue, messageIndex) => {
    const message = asRecord(messageValue);
    const author = asRecord(message?.author);
    if (author?.role !== "user") {
      return;
    }
    sawUserMessage = true;
    const content = asRecord(message?.content);
    const contentParts = content?.parts;
    if (!Array.isArray(contentParts)) {
      return;
    }
    contentParts.forEach((part, partIndex) => {
      if (typeof part === "string" && part.length > 0) {
        parts.push({ messageIndex, partIndex, text: part });
      }
    });
  });

  if (parts.length > 0) {
    if (parts.some((part) => part.text.includes(PART_SEPARATOR))) {
      return {
        kind: "unprotectable",
        reason: "message text contains the internal part separator",
      };
    }
    return { kind: "parts", parts };
  }
  if (!sawUserMessage) {
    // Regenerations, tool continuations, and other server-driven turns can use
    // this endpoint without a newly typed user message.
    return { kind: "skip" };
  }
  // A user message with no string parts is safe only when it is genuinely an
  // attachment-only turn. A nominal text message with an unfamiliar shape
  // means ChatGPT changed its payload contract, so fail closed.
  const hasUnrecognizedTextMessage = messages.some((messageValue) => {
    const message = asRecord(messageValue);
    const author = asRecord(message?.author);
    const content = asRecord(message?.content);
    return author?.role === "user" && content?.content_type === "text";
  });
  return hasUnrecognizedTextMessage
    ? {
        kind: "unprotectable",
        reason: "user text message has an unfamiliar content shape",
      }
    : { kind: "skip" };
}

function lastUserMessageId(messages: readonly unknown[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = asRecord(messages[index]);
    const author = asRecord(message?.author);
    if (author?.role === "user" && typeof message?.id === "string") {
      return message.id;
    }
  }
  return null;
}

function parseConversationBody(
  endpoint: EndpointKind,
  bodyText: string | null
): ParsedConversationBody {
  if (bodyText === null) {
    return {
      kind: "unprotectable",
      reason: "request body could not be read",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { kind: "unprotectable", reason: "request body is not JSON" };
  }
  const record = asRecord(parsed);
  if (!record) {
    return { kind: "unprotectable", reason: "unexpected request body shape" };
  }
  const messages = record.messages;
  if (!Array.isArray(messages)) {
    // The prepare call normally contains no user text, while a continuation
    // legitimately reuses an existing message. Any other main-send shape is
    // treated as a site change and blocked by default.
    if (endpoint === "prepare" || record.action === "continue") {
      return { kind: "skip" };
    }
    return {
      kind: "unprotectable",
      reason: "no messages array in conversation body",
    };
  }
  const extracted = userTextParts(messages);
  if (extracted.kind !== "parts") {
    return extracted;
  }
  return { kind: "parsed", messages, parts: extracted.parts, record };
}

function requestConversationId(
  record: Record<string, unknown>,
  messages: readonly unknown[],
  pathname: string,
  resolveConversationId: (conversationId: string) => string
): string | null {
  const siteConversationId =
    typeof record.conversation_id === "string"
      ? record.conversation_id
      : conversationIdFromPath(pathname);
  if (siteConversationId) {
    return resolveConversationId(siteConversationId);
  }
  const messageId = lastUserMessageId(messages);
  return messageId ? `chatgpt:new:${messageId}` : null;
}

function buildBodyWithProtectedParts(
  record: Record<string, unknown>,
  messages: readonly unknown[],
  parts: readonly TextPart[],
  protectedPrompt: string
): string {
  const protectedParts = protectedPrompt.split(PART_SEPARATOR);
  if (protectedParts.length !== parts.length) {
    throw new Error("protected message parts could not be reconstructed");
  }

  const nextMessages = [...messages];
  const byMessage = new Map<number, TextPart[]>();
  for (const part of parts) {
    const group = byMessage.get(part.messageIndex) ?? [];
    group.push(part);
    byMessage.set(part.messageIndex, group);
  }

  for (const [messageIndex, messageParts] of byMessage) {
    const message = asRecord(messages[messageIndex]);
    const content = asRecord(message?.content);
    if (!(message && content && Array.isArray(content.parts))) {
      throw new Error("message body changed during protection");
    }
    const nextParts = [...content.parts];
    for (const part of messageParts) {
      const protectedPart = protectedParts[parts.indexOf(part)];
      if (protectedPart === undefined) {
        throw new Error("protected message part is missing");
      }
      nextParts[part.partIndex] = protectedPart;
    }
    nextMessages[messageIndex] = {
      ...message,
      content: { ...content, parts: nextParts },
    };
  }

  return JSON.stringify({ ...record, messages: nextMessages });
}

export function createChatgptAdapter(): SiteAdapter {
  // Permanent ChatGPT IDs can be assigned only after a new chat's first send.
  // Resolve those IDs back to the provisional key used for that first protect
  // so one ChatGuard (and one stable placeholder table) spans the transition.
  const conversationAliases = new Map<string, string>();

  const resolveConversationId = (conversationId: string): string =>
    conversationAliases.get(conversationId) ?? conversationId;

  const protectDecision = (
    url: string,
    bodyText: string | null,
    pathname: string
  ): ProtectDecision => {
    const endpoint = endpointKind(url);
    if (!endpoint) {
      return { kind: "skip" };
    }
    const parsed = parseConversationBody(endpoint, bodyText);
    if (parsed.kind !== "parsed") {
      return parsed;
    }
    const { messages, parts, record } = parsed;
    const conversationId = requestConversationId(
      record,
      messages,
      pathname,
      resolveConversationId
    );
    if (!conversationId) {
      return {
        kind: "unprotectable",
        reason: "no conversation or user-message identifier",
      };
    }

    const prompt = parts.map((part) => part.text).join(PART_SEPARATOR);
    return {
      kind: "protect",
      target: {
        conversationId,
        prompt,
        buildBody: (protectedPrompt) =>
          buildBodyWithProtectedParts(record, messages, parts, protectedPrompt),
      },
    };
  };

  return {
    id: "chatgpt",
    label: "chatgpt.com",
    matches: (host) => host === "chatgpt.com" || host.endsWith(".chatgpt.com"),
    chipPlacement: (composer) => {
      const composerSurface = composer.closest("form") ?? composer;
      const surfaceRect = composerSurface.getBoundingClientRect();
      return {
        // Match Claude's visual relationship: inset from the input's right
        // edge and float just above the full input surface.
        bottom: surfaceRect.top - 8,
        right: surfaceRect.right - 16,
      };
    },
    findComposer: () =>
      document.querySelector<HTMLElement>(
        '#prompt-textarea[contenteditable="true"]'
      ) ??
      document.querySelector<HTMLElement>(
        '[name="prompt-textarea"][aria-label="Chat with ChatGPT"]'
      ),
    conversationId: (pathname) => {
      const siteConversationId = conversationIdFromPath(pathname);
      return siteConversationId
        ? resolveConversationId(siteConversationId)
        : null;
    },
    registerConversationAlias: (conversationId, siteConversationId) => {
      conversationAliases.set(siteConversationId, conversationId);
    },
    isProtectedEndpoint: (url, method) =>
      method === "POST" && endpointKind(url) !== null,
    keepTokensSelector: '[data-message-author-role="user"]',
    protectDecision,
  };
}

export const chatgptAdapter = createChatgptAdapter();
