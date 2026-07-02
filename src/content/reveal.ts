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

function isExcluded(node: Text): boolean {
  const parent = node.parentElement;
  return (
    parent !== null &&
    parent.closest('[contenteditable="true"], [data-drawbridge]') !== null
  );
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
  getConversationId: () => string | null
): void {
  const pendingNodes = new Set<Text>();
  let scheduled = false;

  const flush = async (): Promise<void> => {
    scheduled = false;
    const conversationId = getConversationId();
    const nodes = Array.from(pendingNodes).filter(shouldReveal);
    pendingNodes.clear();
    if (nodes.length === 0 || !conversationId) {
      return;
    }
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
      return;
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
  };

  const schedule = (): void => {
    if (scheduled) {
      return;
    }
    scheduled = true;
    setTimeout(() => {
      fireAndForget(flush());
    }, 120);
  };

  const enqueue = (node: Text): void => {
    if (shouldReveal(node)) {
      pendingNodes.add(node);
      schedule();
    }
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
