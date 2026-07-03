import { PLACEHOLDER_PATTERN } from "@nationaldesignstudio/rampart";
import { fireAndForget } from "../lib/async";
import type { RevealResponse } from "../lib/messages";

// Two transforms on rendered messages, both swapping text in place (no wrapper
// elements) so the site's React reconciliation has nothing to fight with:
//  - Reveal: assistant replies echo tokens like [GIVEN_NAME_1]; restore the
//    real values so replies read naturally.
//  - Mask: the user's own message bubbles first render the real text they
//    typed (optimistically, before the server's tokenized copy arrives);
//    replace the real values with their tokens so the user only ever sees the
//    redaction, never their raw PII.

const freshPattern = (): RegExp => new RegExp(PLACEHOLDER_PATTERN.source, "g");

// Composer + our own UI: never touched by either transform.
const NEVER_TOUCH = '[contenteditable="true"], [data-drawbridge]';

// Nodes we've written (or decided not to change), so we don't reprocess them.
// `processed` tracks reveal; `maskedTo` tracks mask — kept separate so toggling
// revealOwnMessages can re-transform a node the other pass already handled.
const processed = new WeakMap<Text, string>();
const maskedTo = new WeakMap<Text, string>();

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Per-conversation value -> token map for masking user messages, populated at
// send time from the (raw, tokenized) pair the protect round-trip produced.
const maskByConversation = new Map<string, Map<string, string>>();

// The inverse (token -> value), used to reveal known tokens synchronously in
// the observer callback with no round-trip. That is what stops the streaming
// assistant reply from strobing between tokens and values: an async reveal
// paints the token before each replacement lands; a synchronous one replaces
// it before paint.
const revealByConversation = new Map<string, Map<string, string>>();

// Container selector whose tokens stay visible and whose real values get masked
// (the user's own messages). Set by startRevealObserver.
let keepTokensSelector: string | undefined;

// When true, the user opted to see real values in their own messages, so those
// containers are revealed like assistant replies instead of masked.
let revealOwnMessages = false;

// Assigned by startRevealObserver; re-runs the transform over user messages
// after the toggle flips so already-rendered bubbles switch immediately.
let refreshUserMessages: (() => void) | null = null;

export function setRevealOwnMessages(value: boolean): void {
  if (revealOwnMessages === value) {
    return;
  }
  revealOwnMessages = value;
  refreshUserMessages?.();
}

function matchesSelector(node: Text, selector: string): boolean {
  const parent = node.parentElement;
  return parent !== null && parent.closest(selector) !== null;
}

function isUserMessage(node: Text): boolean {
  return (
    keepTokensSelector !== undefined &&
    matchesSelector(node, keepTokensSelector)
  );
}

// Align the raw text with its tokenized form to recover value -> token pairs:
// the non-PII literals are identical in both, so the gaps in raw that line up
// with tokens in tokenized are the real values.
function deriveMaskPairs(raw: string, tokenized: string): [string, string][] {
  const pattern = freshPattern();
  const literals: string[] = [];
  const tokens: string[] = [];
  let last = 0;
  let match = pattern.exec(tokenized);
  while (match !== null) {
    literals.push(tokenized.slice(last, match.index));
    tokens.push(match[0]);
    last = match.index + match[0].length;
    match = pattern.exec(tokenized);
  }
  literals.push(tokenized.slice(last));

  const firstLiteral = literals[0] ?? "";
  if (!raw.startsWith(firstLiteral)) {
    return [];
  }
  const pairs: [string, string][] = [];
  let pos = firstLiteral.length;
  for (let i = 0; i < tokens.length; i += 1) {
    const nextLiteral = literals[i + 1] ?? "";
    let end: number;
    if (nextLiteral.length === 0) {
      if (i !== tokens.length - 1) {
        return [];
      }
      end = raw.length;
    } else {
      end = raw.indexOf(nextLiteral, pos);
      if (end === -1) {
        return [];
      }
    }
    const token = tokens[i];
    if (token !== undefined) {
      pairs.push([raw.slice(pos, end), token]);
    }
    pos = end + nextLiteral.length;
  }
  return pairs;
}

function maskNode(node: Text, map: Map<string, string>): void {
  const values = Array.from(map.keys())
    .filter((value) => value.length > 0)
    // Longest-first so the alternation prefers the longer value at each spot.
    .sort((a, b) => b.length - a.length);
  if (values.length > 0) {
    // One left-to-right pass. A split/join loop re-scanned its own output, so a
    // short value (e.g. a building number "2") matched the digit inside a token
    // it had just inserted ("[BUILDING_NUMBER_2]"), corrupting it and looping
    // forever. replace() never re-scans inserted text, so this can't happen.
    const pattern = new RegExp(values.map(escapeRegExp).join("|"), "g");
    const out = node.data.replace(pattern, (match) => map.get(match) ?? match);
    if (out !== node.data) {
      node.data = out;
    }
  }
  // Record what we produced so the observer skips our own write (loop guard).
  maskedTo.set(node, node.data);
}

function maskContainer(container: Element, map: Map<string, string>): void {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current) {
    maskNode(current as Text, map);
    current = walker.nextNode();
  }
}

// Reveal known tokens in place, synchronously. Tokens include their brackets so
// [GIVEN_NAME_1] can't partial-match [GIVEN_NAME_11]. Returns true when no
// resolvable tokens remain (nothing left for the async fallback to do).
function revealNodeLocally(node: Text, map: Map<string, string>): boolean {
  let out = node.data;
  for (const [token, value] of map) {
    if (out.includes(token)) {
      out = out.split(token).join(value);
    }
  }
  const fullyResolved = !freshPattern().test(out);
  if (out !== node.data) {
    node.data = out;
    if (fullyResolved) {
      processed.set(node, out);
    }
  }
  return fullyResolved;
}

// Record a completed protection so the user's rendered message can be masked.
// Called from the content script when a send's protect round-trip returns.
export function noteProtected(
  conversationId: string,
  raw: string,
  tokenized: string
): void {
  const pairs = deriveMaskPairs(raw, tokenized);
  if (pairs.length === 0) {
    return;
  }
  let map = maskByConversation.get(conversationId);
  if (!map) {
    map = new Map();
    maskByConversation.set(conversationId, map);
  }
  let revealMap = revealByConversation.get(conversationId);
  if (!revealMap) {
    revealMap = new Map();
    revealByConversation.set(conversationId, revealMap);
  }
  for (const [value, token] of pairs) {
    map.set(value, token);
    revealMap.set(token, value);
  }
  // If the user chose to see real values, leave the optimistic render alone and
  // let the reveal pass restore values once claude.ai reconciles to tokens.
  if (!revealOwnMessages && keepTokensSelector) {
    for (const container of document.querySelectorAll(keepTokensSelector)) {
      maskContainer(container, map);
    }
  }
}

export function startRevealObserver(
  getConversationId: () => string | null,
  keepTokens?: string
): void {
  keepTokensSelector = keepTokens;

  // Each pending reveal node is pinned to the conversation active when it was
  // enqueued. Placeholder numbering restarts per conversation, so [GIVEN_NAME_1]
  // means different people in different chats; resolving against the wrong one
  // would write one chat's value into another. Pinning survives SPA navigation.
  const pinned = new Map<Text, string>();
  let scheduled = false;
  // Consecutive failed flushes. A dead service worker or offscreen-boot race
  // makes reveal transiently fail; retry a bounded number of times rather than
  // dropping the nodes or spinning on a permanently broken channel.
  let failedFlushes = 0;
  const MAX_FLUSH_RETRIES = 6;

  const isRevealTarget = (node: Text): boolean => {
    if (!node.isConnected || matchesSelector(node, NEVER_TOUCH)) {
      return false;
    }
    // User messages are revealed only when the user opted in; otherwise their
    // tokens stay visible (masking handles their real values).
    if (isUserMessage(node) && !revealOwnMessages) {
      return false;
    }
    if (processed.get(node) === node.data) {
      return false;
    }
    return freshPattern().test(node.data);
  };

  const revealGroup = async (
    conversationId: string,
    nodes: readonly Text[]
  ): Promise<boolean> => {
    const texts = nodes.map((node) => node.data);
    const response = (await chrome.runtime
      .sendMessage({
        target: "background",
        kind: "reveal",
        conversationId,
        texts,
      })
      .catch(() => null)) as RevealResponse | null;
    if (!response?.ok) {
      return false;
    }
    nodes.forEach((node, index) => {
      const revealed = response.texts[index];
      // Streaming may have appended to the node while the request was in
      // flight; skip it and let the next mutation re-queue the final text.
      if (revealed === undefined || node.data !== texts[index]) {
        return;
      }
      if (revealed !== node.data) {
        node.data = revealed;
      }
      processed.set(node, node.data);
    });
    return true;
  };

  const flush = async (): Promise<void> => {
    scheduled = false;
    const groups = new Map<string, Text[]>();
    for (const [node, conversationId] of pinned) {
      if (isRevealTarget(node)) {
        const group = groups.get(conversationId) ?? [];
        group.push(node);
        groups.set(conversationId, group);
      }
    }
    pinned.clear();
    const results = await Promise.all(
      Array.from(groups, ([conversationId, nodes]) =>
        revealGroup(conversationId, nodes).then((ok) => ({
          ok,
          conversationId,
          nodes,
        }))
      )
    );
    const failed = results.filter((result) => !result.ok);
    if (failed.length === 0) {
      failedFlushes = 0;
      return;
    }
    failedFlushes += 1;
    if (failedFlushes > MAX_FLUSH_RETRIES) {
      failedFlushes = 0;
      return;
    }
    for (const result of failed) {
      for (const node of result.nodes) {
        if (isRevealTarget(node)) {
          pinned.set(node, result.conversationId);
        }
      }
    }
    schedule(200 * failedFlushes);
  };

  const schedule = (delayMs = 120): void => {
    if (scheduled) {
      return;
    }
    scheduled = true;
    setTimeout(() => {
      fireAndForget(flush());
    }, delayMs);
  };

  const process = (node: Text): void => {
    if (!node.isConnected || matchesSelector(node, NEVER_TOUCH)) {
      return;
    }
    const conversationId = getConversationId();
    // Default: mask the user's own messages (real values -> tokens). Skip if we
    // already produced this exact text, so masking never re-runs on its own
    // output.
    if (isUserMessage(node) && !revealOwnMessages) {
      if (conversationId !== null && maskedTo.get(node) !== node.data) {
        const map = maskByConversation.get(conversationId);
        if (map) {
          maskNode(node, map);
        }
      }
      return;
    }
    // Otherwise reveal (assistant replies, or user messages when opted in).
    // Without a conversation there is no table to resolve against; drop the
    // node rather than guess. It re-enqueues on the next mutation.
    if (conversationId === null || !isRevealTarget(node)) {
      return;
    }
    // Fast path: reveal known tokens synchronously, before paint, so streaming
    // replies never flash the token. Only fall back to the async offscreen
    // reveal for tokens not seen this session (e.g. reloaded history).
    const revealMap = revealByConversation.get(conversationId);
    if (revealMap && revealNodeLocally(node, revealMap)) {
      return;
    }
    pinned.set(node, conversationId);
    schedule();
  };

  const collect = (root: Node): void => {
    if (root instanceof Text) {
      process(root);
      return;
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let current = walker.nextNode();
    while (current) {
      process(current as Text);
      current = walker.nextNode();
    }
  };

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (
        mutation.type === "characterData" &&
        mutation.target instanceof Text
      ) {
        process(mutation.target);
      }
      for (const added of Array.from(mutation.addedNodes)) {
        collect(added);
      }
    }
  });

  refreshUserMessages = () => {
    if (!keepTokensSelector) {
      return;
    }
    for (const container of document.querySelectorAll(keepTokensSelector)) {
      collect(container);
    }
  };

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  collect(document.body);
}
