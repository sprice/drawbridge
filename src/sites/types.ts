/**
 * A site adapter is everything Drawbridge needs to know about one web app:
 * where the composer lives, which requests carry outbound messages, and how
 * to identify a conversation. The rest of the extension is site-agnostic —
 * supporting a new chat site means writing one adapter and adding the site
 * to the manifest's content_scripts matches.
 */

/** One outbound message caught by the fetch guard, ready to be rewritten. */
export interface ProtectTarget {
  /** Rebuild the request body with the protected prompt swapped in. */
  readonly buildBody: (protectedPrompt: string) => string;
  /** Conversation key: placeholder numbering stays stable within it. */
  readonly conversationId: string;
  /** The user-typed text that must be protected before it leaves. */
  readonly prompt: string;
}

/**
 * What the fetch guard should do with a request to a protected endpoint.
 * `skip` is only for requests that genuinely carry no new user text (e.g. a
 * retry of an already-protected message). `unprotectable` means the endpoint
 * should carry a message but its body couldn't be read or parsed — the guard
 * fails closed on it, never silently forwarding raw text.
 */
export type ProtectDecision =
  | { readonly kind: "protect"; readonly target: ProtectTarget }
  | { readonly kind: "skip" }
  | { readonly kind: "unprotectable"; readonly reason: string };

/** Viewport coordinates for the chip's right edge and bottom edge. */
export interface ChipPlacement {
  readonly bottom: number;
  readonly right: number;
}

export interface SiteAdapter {
  /** Site-specific chip placement when the editable area is not the full input. */
  readonly chipPlacement?: (composer: HTMLElement) => ChipPlacement;
  /** Conversation key for the current page, if one is identifiable. */
  readonly conversationId: (pathname: string) => string | null;
  /** The message composer element, if present on the current page. */
  readonly findComposer: () => HTMLElement | null;
  /** Stable identifier, e.g. "claude". */
  readonly id: string;
  /**
   * Cheap pre-check so the fetch guard only reads request bodies for
   * endpoints that can carry an outbound message.
   */
  readonly isProtectedEndpoint: (url: string, method: string) => boolean;
  /**
   * CSS selector for containers whose placeholder tokens should stay visible
   * instead of being revealed — e.g. the user's own sent messages, so they can
   * see that redaction happened. Reveal skips text inside these; assistant
   * replies (outside the selector) are still restored to real values.
   */
  readonly keepTokensSelector?: string;
  /** Human-readable site name, e.g. "claude.ai". */
  readonly label: string;
  /** Whether this adapter handles the given hostname. */
  readonly matches: (host: string) => boolean;
  /**
   * Decide what to do with a request to a protected endpoint. `bodyText` is
   * null when the guard could not read the body (e.g. Blob/stream) — the
   * adapter should then return `unprotectable` so the send fails closed.
   */
  readonly protectDecision: (
    url: string,
    bodyText: string | null,
    pathname: string
  ) => ProtectDecision;
  /**
   * Register a site conversation ID as an alias for an existing Drawbridge
   * conversation key. ChatGPT needs this when a new chat starts at `/` and
   * only receives its permanent `/c/<id>` URL after the first send.
   */
  readonly registerConversationAlias?: (
    conversationId: string,
    siteConversationId: string
  ) => void;
}
