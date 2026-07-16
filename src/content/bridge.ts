import type { Settings } from "../lib/settings";

// window.postMessage protocol between the MAIN-world fetch guard (page.ts)
// and the isolated-world content script, which is the only side that can
// reach chrome.runtime.
//
// Trust boundary: patching the page's fetch requires running in the page's
// MAIN world, and MAIN <-> isolated messaging goes over window.postMessage,
// which any other MAIN-world script on the page can observe and forge. So a
// hostile script injected into the site's page could read raw prompts, spoof
// a protect result, or post settings to disable protection. Such a script can
// already read the composer directly, so this does not lower the bar against
// first-party or same-page attackers — but it means Drawbridge cannot defend
// against a compromised page. Closing this fully needs closure-injected code
// with an out-of-band nonce; tracked as future work.

export const PAGE_SOURCE = "drawbridge-page";
export const CONTENT_SOURCE = "drawbridge-content";

export type PageToContent =
  | {
      readonly source: typeof PAGE_SOURCE;
      readonly kind: "protect";
      readonly id: number;
      readonly conversationId: string;
      readonly text: string;
    }
  | {
      readonly source: typeof PAGE_SOURCE;
      readonly kind: "blocked";
      readonly reason: string;
    };

export type ContentToPage =
  | {
      readonly source: typeof CONTENT_SOURCE;
      readonly kind: "settings";
      readonly settings: Settings;
    }
  | {
      readonly source: typeof CONTENT_SOURCE;
      readonly kind: "conversation-alias";
      /** Existing Drawbridge key used before the site assigned its ID. */
      readonly conversationId: string;
      /** Permanent conversation ID that should resolve to that key. */
      readonly siteConversationId: string;
    }
  | {
      readonly source: typeof CONTENT_SOURCE;
      readonly kind: "protect-result";
      readonly id: number;
      readonly ok: boolean;
      readonly text?: string;
      readonly error?: string;
      // Model was unavailable; only structured-PII heuristics ran. page.ts fails
      // closed on this when blockOnFailure is set.
      readonly degraded?: boolean;
    };
