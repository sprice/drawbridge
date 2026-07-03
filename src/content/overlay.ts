// All Drawbridge UI is fixed-position elements marked data-drawbridge, so
// the reveal observer can skip them and the host site's styles never apply.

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
    "font: 500 12px/1.4 system-ui, sans-serif",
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

export function setChip(state: ChipState, anchor: DOMRect | null): void {
  const element = ensureChip();
  if (state.kind === "hidden" || !anchor) {
    element.style.display = "none";
    return;
  }

  const styles: Record<
    Exclude<ChipState["kind"], "hidden">,
    [string, string]
  > = {
    off: ["rgba(120, 120, 120, 0.12)", "rgb(95, 94, 90)"],
    clean: ["rgba(29, 158, 117, 0.12)", "rgb(15, 110, 86)"],
    loading: ["rgba(120, 120, 120, 0.12)", "rgb(95, 94, 90)"],
    found: ["rgba(234, 159, 39, 0.2)", "rgb(133, 79, 11)"],
    limited: ["rgba(234, 159, 39, 0.2)", "rgb(133, 79, 11)"],
    error: ["rgba(226, 75, 74, 0.15)", "rgb(163, 45, 45)"],
  };
  const labels: Record<Exclude<ChipState["kind"], "hidden">, string> = {
    off: "Drawbridge off",
    clean: "Drawbridge • no PII detected",
    loading: "Drawbridge • loading model…",
    found: "", // set below with the live count
    limited: "Drawbridge • limited — model offline, names not scanned",
    error: "Drawbridge • scan failed",
  };

  const [background, color] = styles[state.kind];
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

  // Float clearly above the composer's top edge, right-aligned to it, with a
  // gap so it sits fully outside the input. Anchoring by the chip's bottom
  // keeps the gap consistent regardless of chip height.
  element.style.display = "inline-flex";
  element.style.left = "auto";
  element.style.top = "auto";
  element.style.right = `${Math.max(8, window.innerWidth - anchor.right)}px`;
  element.style.bottom = `${Math.max(8, window.innerHeight - anchor.top + 28)}px`;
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
