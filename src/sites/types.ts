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

export interface SiteAdapter {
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
  /** Human-readable site name, e.g. "claude.ai". */
  readonly label: string;
  /** Whether this adapter handles the given hostname. */
  readonly matches: (host: string) => boolean;
  /**
   * Parse a request body from a protected endpoint. Returns null when the
   * request carries no user prompt (e.g. title generation, telemetry).
   */
  readonly protectTarget: (
    url: string,
    bodyText: string
  ) => ProtectTarget | null;
}
