import type { Settings } from "../lib/settings";

// window.postMessage protocol between the MAIN-world fetch guard (page.ts)
// and the isolated-world content script, which is the only side that can
// reach chrome.runtime.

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
      readonly kind: "protect-result";
      readonly id: number;
      readonly ok: boolean;
      readonly text?: string;
      readonly error?: string;
    };
