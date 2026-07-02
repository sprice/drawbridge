import { PLACEHOLDER_PATTERN } from "@nationaldesignstudio/rampart";
import { fireAndForget } from "../lib/async";
import type { RevealResponse } from "../lib/messages";

// Rehydrates placeholder tokens in rendered messages: the assistant's
// streamed replies echo tokens like [GIVEN_NAME_1], and after a reload the
// server's copy of the user's own messages contains them too. Text nodes are
// swapped in place — no wrapper elements — so the site's React reconciliation
// has nothing to fight with.

const freshPattern = (): RegExp => new RegExp(PLACEHOLDER_PATTERN.source, "g");

// Remembers the last data we wrote (or decided not to change) per node, so a
// token the session table can't resolve doesn't loop through reveal forever.
const processed = new WeakMap<Text, string>();

// Text inside these is never revealed: the composer and our own UI, plus any
// site-specific "keep tokens visible" containers (e.g. the user's own sent
// messages). Set once by startRevealObserver.
let exclusionSelector = '[contenteditable="true"], [data-drawbridge]';

function isExcluded(node: Text): boolean {
  const parent = node.parentElement;
  return parent !== null && parent.closest(exclusionSelector) !== null;
}

function shouldReveal(node: Text): boolean {
  if (!node.isConnected || isExcluded(node)) {
    return false;
  }
  if (processed.get(node) === node.data) {
    return false;
  }
  return freshPattern().test(node.data);
}

export function startRevealObserver(
  getConversationId: () => string | null,
  keepTokensSelector?: string
): void {
  if (keepTokensSelector) {
    exclusionSelector = `${exclusionSelector}, ${keepTokensSelector}`;
  }
  // Each pending node is pinned to the conversation that was active when it
  // was enqueued. Placeholder numbering restarts per conversation, so
  // [GIVEN_NAME_1] means different people in different chats; revealing a
  // node against the wrong conversation's table would write one chat's real
  // value into another chat's message. Pinning keeps each node resolving
  // against its own conversation even after an SPA navigation.
  const pinned = new Map<Text, string>();
  let scheduled = false;
  // Consecutive failed flushes. A dead service worker or offscreen-boot race
  // makes reveal transiently fail; retry a bounded number of times rather than
  // dropping the nodes (placeholders would otherwise stay on screen forever)
  // or spinning on a permanently broken channel.
  let failedFlushes = 0;
  const MAX_FLUSH_RETRIES = 6;

  // Returns true if the reveal succeeded (nodes may then be released).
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
      if (shouldReveal(node)) {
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
    // Re-pin the still-relevant nodes and retry with backoff.
    for (const result of failed) {
      for (const node of result.nodes) {
        if (shouldReveal(node)) {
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

  const enqueue = (node: Text): void => {
    if (!shouldReveal(node)) {
      return;
    }
    const conversationId = getConversationId();
    // Without a conversation there is no table to resolve against; drop the
    // node rather than guess. It re-enqueues on the next mutation.
    if (conversationId === null) {
      return;
    }
    pinned.set(node, conversationId);
    schedule();
  };

  const collect = (root: Node): void => {
    if (root instanceof Text) {
      enqueue(root);
      return;
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let current = walker.nextNode();
    while (current) {
      enqueue(current as Text);
      current = walker.nextNode();
    }
  };

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (
        mutation.type === "characterData" &&
        mutation.target instanceof Text
      ) {
        enqueue(mutation.target);
      }
      for (const added of Array.from(mutation.addedNodes)) {
        collect(added);
      }
    }
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  collect(document.body);
}
