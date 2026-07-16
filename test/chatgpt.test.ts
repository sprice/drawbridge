import assert from "node:assert/strict";
import test from "node:test";
import { createChatgptAdapter } from "../src/sites/chatgpt.ts";

const endpoint = "https://chatgpt.com/backend-api/f/conversation";

function messageBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    action: "next",
    conversation_id: "conversation-123",
    messages: [
      {
        id: "message-123",
        author: { role: "user" },
        content: {
          content_type: "text",
          parts: ["Email Alice at alice@example.com"],
        },
      },
    ],
    ...overrides,
  });
}

test("matches ChatGPT DOM and endpoint contracts", () => {
  const adapter = createChatgptAdapter();
  assert.equal(adapter.matches("chatgpt.com"), true);
  assert.equal(adapter.matches("example.com"), false);
  assert.equal(adapter.conversationId("/c/abc12345"), "abc12345");
  assert.equal(adapter.conversationId("/g/gizmo-123/c/abc12345"), "abc12345");
  assert.equal(adapter.isProtectedEndpoint(endpoint, "POST"), true);
  assert.equal(
    adapter.isProtectedEndpoint(`${endpoint}/prepare`, "POST"),
    true
  );
  assert.equal(
    adapter.isProtectedEndpoint(
      "https://chatgpt.com/backend-api/conversation/implicit_message_feedback",
      "POST"
    ),
    false
  );
});

test("rewrites user text while preserving attachments and request metadata", () => {
  const adapter = createChatgptAdapter();
  const body = messageBody({
    custom: { untouched: true },
    messages: [
      {
        id: "message-123",
        author: { role: "user" },
        content: {
          content_type: "multimodal_text",
          parts: [
            { content_type: "image_asset_pointer", asset_pointer: "file-123" },
            "Email Alice at alice@example.com",
          ],
        },
      },
    ],
  });
  const decision = adapter.protectDecision(endpoint, body, "/c/abc12345");
  assert.equal(decision.kind, "protect");
  if (decision.kind !== "protect") {
    return;
  }
  assert.equal(decision.target.conversationId, "conversation-123");
  assert.equal(decision.target.prompt, "Email Alice at alice@example.com");
  const rebuilt = JSON.parse(
    decision.target.buildBody("Email [GIVEN_NAME_1] at [EMAIL_1]")
  );
  assert.deepEqual(rebuilt.custom, { untouched: true });
  assert.deepEqual(rebuilt.messages[0].content.parts, [
    { content_type: "image_asset_pointer", asset_pointer: "file-123" },
    "Email [GIVEN_NAME_1] at [EMAIL_1]",
  ]);
});

test("protects every string part without changing the outgoing structure", () => {
  const adapter = createChatgptAdapter();
  const body = messageBody({
    messages: [
      {
        id: "message-123",
        author: { role: "user" },
        content: {
          content_type: "text",
          parts: ["Alice", "alice@example.com"],
        },
      },
    ],
  });
  const decision = adapter.protectDecision(endpoint, body, "/c/abc12345");
  assert.equal(decision.kind, "protect");
  if (decision.kind !== "protect") {
    return;
  }
  const separator = decision.target.prompt.slice(
    "Alice".length,
    -"alice@example.com".length
  );
  const rebuilt = JSON.parse(
    decision.target.buildBody(`[GIVEN_NAME_1]${separator}[EMAIL_1]`)
  );
  assert.deepEqual(rebuilt.messages[0].content.parts, [
    "[GIVEN_NAME_1]",
    "[EMAIL_1]",
  ]);
});

test("uses a provisional key for a new chat and aliases its permanent ID", () => {
  const adapter = createChatgptAdapter();
  const body = messageBody({ conversation_id: null });
  const first = adapter.protectDecision(endpoint, body, "/");
  assert.equal(first.kind, "protect");
  if (first.kind !== "protect") {
    return;
  }
  assert.equal(first.target.conversationId, "chatgpt:new:message-123");

  adapter.registerConversationAlias?.(
    "chatgpt:new:message-123",
    "permanent-456"
  );
  const next = adapter.protectDecision(
    endpoint,
    messageBody({ conversation_id: "permanent-456" }),
    "/c/permanent-456"
  );
  assert.equal(next.kind, "protect");
  if (next.kind === "protect") {
    assert.equal(next.target.conversationId, "chatgpt:new:message-123");
  }
  assert.equal(
    adapter.conversationId("/c/permanent-456"),
    "chatgpt:new:message-123"
  );
});

test("skips text-free prepare and retry calls", () => {
  const adapter = createChatgptAdapter();
  assert.deepEqual(
    adapter.protectDecision(`${endpoint}/prepare`, "{}", "/c/abc12345"),
    { kind: "skip" }
  );
  assert.deepEqual(
    adapter.protectDecision(
      endpoint,
      JSON.stringify({ action: "continue", conversation_id: "abc12345" }),
      "/c/abc12345"
    ),
    { kind: "skip" }
  );
});

test("fails closed on unreadable or unfamiliar primary message bodies", () => {
  const adapter = createChatgptAdapter();
  assert.equal(
    adapter.protectDecision(endpoint, null, "/").kind,
    "unprotectable"
  );
  assert.equal(
    adapter.protectDecision(endpoint, "not json", "/").kind,
    "unprotectable"
  );
  assert.equal(
    adapter.protectDecision(endpoint, JSON.stringify({ action: "next" }), "/")
      .kind,
    "unprotectable"
  );
});
