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

  let settings: Settings = { enabled: true, blockOnFailure: true };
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
    const entry = pending.get(data.id);
    if (!entry) {
      return;
    }
    pending.delete(data.id);
    if (data.ok && typeof data.text === "string") {
      entry.resolve(data.text);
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
    const target =
      bodyText === null ? null : adapter.protectTarget(url, bodyText);
    if (!target) {
      return await originalFetch(input, init);
    }

    let protectedPrompt: string;
    try {
      protectedPrompt = await requestProtect(
        target.conversationId,
        target.prompt
      );
    } catch (error) {
      if (settings.blockOnFailure) {
        notifyBlocked(String(error));
        throw new TypeError(
          "Drawbridge blocked this request: the PII scan did not complete."
        );
      }
      return await originalFetch(input, init);
    }

    const nextBody = target.buildBody(protectedPrompt);
    if (typeof init?.body === "string") {
      return await originalFetch(input, { ...init, body: nextBody });
    }
    return await originalFetch(
      new Request(input as Request, { body: nextBody })
    );
  };
}
