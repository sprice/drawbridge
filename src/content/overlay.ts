// All Drawbridge UI is fixed-position elements marked data-drawbridge, so
// the reveal observer can skip them and the host site's styles never apply.

import type { ChipPlacement } from "../sites/types";

export type ChipState =
  | { readonly kind: "hidden" }
  | { readonly kind: "off" }
  | { readonly kind: "clean" }
  | { readonly kind: "loading" }
  | { readonly kind: "found"; readonly count: number }
  | { readonly kind: "limited" }
  | { readonly kind: "error" };

const Z_INDEX = "2147483646";
const HIGHLIGHT_BG = "rgba(234, 159, 39, 0.28)";
const HIGHLIGHT_BORDER = "1.5px dotted rgb(180, 117, 23)";

type VisibleChipState = Exclude<ChipState["kind"], "hidden">;
type ChipTheme = "dark" | "light";
type ChipColors = readonly [background: string, color: string];

// Solid theme-aware surfaces keep every small-text combination comfortably
// above WCAG AA (the lowest pair is 6.67:1) on both host applications.
export const CHIP_COLORS: Record<
  ChipTheme,
  Record<VisibleChipState, ChipColors>
> = {
  light: {
    off: ["#eceae5", "#44423e"],
    clean: ["#ddf4eb", "#075e49"],
    loading: ["#eceae5", "#44423e"],
    found: ["#f8e4c0", "#744207"],
    limited: ["#f8e4c0", "#744207"],
    error: ["#f8dedc", "#842a2c"],
  },
  dark: {
    off: ["#353532", "#f1efe8"],
    clean: ["#123f35", "#b5ead9"],
    loading: ["#353532", "#f1efe8"],
    found: ["#4a3217", "#ffd89a"],
    limited: ["#4a3217", "#ffd89a"],
    error: ["#512727", "#ffc7c2"],
  },
};

let highlightContainer: HTMLDivElement | null = null;
let chip: HTMLDivElement | null = null;

function ensureHighlightContainer(): HTMLDivElement {
  if (highlightContainer?.isConnected) {
    return highlightContainer;
  }
  const container = document.createElement("div");
  container.dataset.drawbridge = "highlights";
  container.style.cssText = `position: fixed; inset: 0; pointer-events: none; z-index: ${Z_INDEX};`;
  document.body.append(container);
  highlightContainer = container;
  return container;
}

export function renderHighlights(rects: readonly DOMRect[]): void {
  const container = ensureHighlightContainer();
  container.replaceChildren();
  for (const rect of rects) {
    if (rect.width === 0 || rect.height === 0) {
      continue;
    }
    const highlight = document.createElement("div");
    highlight.style.cssText = [
      "position: fixed",
      `left: ${rect.left - 1}px`,
      `top: ${rect.top - 1}px`,
      `width: ${rect.width + 2}px`,
      `height: ${rect.height + 2}px`,
      `background: ${HIGHLIGHT_BG}`,
      `border-bottom: ${HIGHLIGHT_BORDER}`,
      "border-radius: 3px",
      "pointer-events: none",
    ].join("; ");
    container.append(highlight);
  }
}

export function clearHighlights(): void {
  highlightContainer?.replaceChildren();
}

function ensureChip(): HTMLDivElement {
  if (chip?.isConnected) {
    return chip;
  }
  const element = document.createElement("div");
  element.dataset.drawbridge = "chip";
  element.style.cssText = [
    "position: fixed",
    "display: none",
    "align-items: center",
    "gap: 6px",
    "padding: 3px 10px",
    "border-radius: 999px",
    "max-width: calc(100vw - 16px)",
    "overflow: hidden",
    "font: 600 12px/1.4 system-ui, sans-serif",
    "text-overflow: ellipsis",
    "white-space: nowrap",
    "pointer-events: auto",
    "cursor: default",
    "user-select: none",
    `z-index: ${Z_INDEX}`,
    "transition: background 0.15s ease",
  ].join("; ");
  document.body.append(element);
  chip = element;
  return element;
}

function themeForPage(): ChipTheme {
  const bodyScheme = getComputedStyle(document.body).colorScheme;
  if (bodyScheme === "dark") {
    return "dark";
  }
  if (bodyScheme === "light") {
    return "light";
  }

  const background = getComputedStyle(document.body).backgroundColor;
  const channels = background
    .match(/[\d.]+/g)
    ?.slice(0, 3)
    .map(Number);
  if (!channels || channels.length < 3) {
    return "light";
  }
  const [red = 255, green = 255, blue = 255] = channels;
  // Perceived brightness is enough for theme selection; the palette itself is
  // contrast-tested independently against its solid background.
  return (red * 299 + green * 587 + blue * 114) / 1000 < 128 ? "dark" : "light";
}

export function setChip(state: ChipState, anchor: ChipPlacement | null): void {
  const element = ensureChip();
  if (state.kind === "hidden" || !anchor) {
    element.style.display = "none";
    return;
  }

  const labels: Record<VisibleChipState, string> = {
    off: "Drawbridge off",
    clean: "Drawbridge • no PII detected",
    loading: "Drawbridge • loading model…",
    found: "", // set below with the live count
    limited: "Drawbridge • limited — model offline, names not scanned",
    error: "Drawbridge • scan failed",
  };

  const [background, color] = CHIP_COLORS[themeForPage()][state.kind];
  element.style.background = background;
  element.style.color = color;
  element.textContent =
    state.kind === "found"
      ? `Drawbridge • ${state.count} ${
          state.count === 1 ? "item" : "items"
        } protected`
      : labels[state.kind];
  element.title =
    "Drawbridge pseudonymizes detected PII on-device (via the Rampart model) before your message is sent. The site sees stable placeholder tokens instead of real values.";

  // The site adapter supplies viewport coordinates so apps whose editable
  // region is narrower than the full input (ChatGPT) can align to the surface.
  element.style.display = "inline-flex";
  element.style.left = "auto";
  element.style.top = "auto";
  element.style.right = `${Math.max(8, window.innerWidth - anchor.right)}px`;
  element.style.bottom = `${Math.max(8, window.innerHeight - anchor.bottom)}px`;
}

let bannerTimer: ReturnType<typeof setTimeout> | undefined;

export function showBanner(message: string): void {
  let banner = document.querySelector<HTMLDivElement>(
    '[data-drawbridge="banner"]'
  );
  if (!banner) {
    banner = document.createElement("div");
    banner.dataset.drawbridge = "banner";
    banner.style.cssText = [
      "position: fixed",
      "top: 16px",
      "left: 50%",
      "transform: translateX(-50%)",
      "max-width: 480px",
      "padding: 10px 16px",
      "border-radius: 8px",
      "background: rgb(80, 19, 19)",
      "color: rgb(252, 235, 235)",
      "font: 400 13px/1.5 system-ui, sans-serif",
      `z-index: ${Z_INDEX}`,
      "box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25)",
    ].join("; ");
    document.body.append(banner);
  }
  banner.textContent = message;
  banner.style.display = "block";
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => {
    banner.style.display = "none";
  }, 8000);
}
