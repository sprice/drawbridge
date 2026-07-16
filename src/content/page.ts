import type { Settings } from "../lib/settings";
import { adapterForHost } from "../sites";
import {
  CONTENT_SOURCE,
  type ContentToPage,
  PAGE_SOURCE,
  type PageToContent,
} from "./bridge";

// Runs in the page's MAIN world. This is the enforcement point: whatever the
// composer UI showed, no outbound message reaches the site's API without
// passing through protect() — including message edits and retries. All
// site-specific knowledge (endpoints, body shape) lives in the adapter.

const PROTECT_TIMEOUT_MS = 20_000;

type PatchedWindow = Window & { __drawbridgePatched?: boolean };

const patchedWindow = window as PatchedWindow;
const adapter = adapterForHost(window.location.host);

if (adapter && !patchedWindow.__drawbridgePatched) {
  patchedWindow.__drawbridgePatched = true;

  let settings: Settings = {
    enabled: true,
    blockOnFailure: true,
    revealOwnMessages: false,
  };
  let nextRequestId = 1;
  const pending = new Map<
    number,
    { resolve: (text: string) => void; reject: (error: Error) => void }
  >();

  window.addEventListener("message", (event) => {
    if (event.source !== window) {
      return;
    }
    const data = event.data as ContentToPage | undefined;
    if (data?.source !== CONTENT_SOURCE) {
      return;
    }
    if (data.kind === "settings") {
      settings = data.settings;
      return;
    }
    if (data.kind === "conversation-alias") {
      adapter.registerConversationAlias?.(
        data.conversationId,
        data.siteConversationId
      );
      return;
    }
    const entry = pending.get(data.id);
    if (!entry) {
      return;
    }
    pending.delete(data.id);
    if (data.ok && typeof data.text === "string") {
      // Model unavailable + user asked to block on failure => fail closed
      // rather than send with only structured-PII heuristics applied.
      if (data.degraded && settings.blockOnFailure) {
        entry.reject(
          new Error("model unavailable — names and addresses were not scanned")
        );
      } else {
        entry.resolve(data.text);
      }
    } else {
      entry.reject(new Error(data.error ?? "protect failed"));
    }
  });

  const requestProtect = (
    conversationId: string,
    text: string
  ): Promise<string> =>
    new Promise((resolve, reject) => {
      const id = nextRequestId;
      nextRequestId += 1;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("PII scan timed out (model may still be loading)"));
      }, PROTECT_TIMEOUT_MS);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      const message: PageToContent = {
        source: PAGE_SOURCE,
        kind: "protect",
        id,
        conversationId,
        text,
      };
      window.postMessage(message, window.location.origin);
    });

  const notifyBlocked = (reason: string): void => {
    const message: PageToContent = {
      source: PAGE_SOURCE,
      kind: "blocked",
      reason,
    };
    window.postMessage(message, window.location.origin);
  };

  const readBody = async (
    input: RequestInfo | URL,
    init: RequestInit | undefined
  ): Promise<string | null> => {
    if (typeof init?.body === "string") {
      return init.body;
    }
    if (input instanceof Request && init?.body === undefined) {
      return await input.clone().text();
    }
    return null;
  };

  const requestUrl = (input: RequestInfo | URL): string => {
    if (typeof input === "string") {
      return input;
    }
    if (input instanceof URL) {
      return input.href;
    }
    return input.url;
  };

  const originalFetch = window.fetch.bind(window);

  // Fail closed by default: a protected endpoint we cannot scan or inspect is
  // blocked, not silently forwarded. Only pass through raw when the user has
  // turned blocking off.
  const blockOrForward = (
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    reason: string
  ): Promise<Response> => {
    if (settings.blockOnFailure) {
      notifyBlocked(reason);
      throw new TypeError(`Drawbridge blocked this request: ${reason}`);
    }
    return originalFetch(input, init);
  };

  // Rewrite only the body, preserving the caller's headers, signal,
  // credentials, and every other init/Request field so the site's request
  // (including its abort controller) keeps working.
  const forwardWithBody = (
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    body: string
  ): Promise<Response> => {
    if (input instanceof Request) {
      return originalFetch(new Request(input, { ...init, body }));
    }
    return originalFetch(input, { ...init, body });
  };

  window.fetch = async (input, init) => {
    if (!settings.enabled) {
      return await originalFetch(input, init);
    }
    const url = requestUrl(input);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    if (!adapter.isProtectedEndpoint(url, method)) {
      return await originalFetch(input, init);
    }

    const bodyText = await readBody(input, init).catch(() => null);
    const decision = adapter.protectDecision(
      url,
      bodyText,
      window.location.pathname
    );
    if (decision.kind === "skip") {
      return await originalFetch(input, init);
    }
    if (decision.kind === "unprotectable") {
      return await blockOrForward(input, init, decision.reason);
    }

    let protectedPrompt: string;
    try {
      protectedPrompt = await requestProtect(
        decision.target.conversationId,
        decision.target.prompt
      );
    } catch (error) {
      return await blockOrForward(input, init, String(error));
    }

    return await forwardWithBody(
      input,
      init,
      decision.target.buildBody(protectedPrompt)
    );
  };
}
