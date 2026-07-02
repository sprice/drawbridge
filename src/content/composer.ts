// claude.ai's composer is a ProseMirror contenteditable. Its DOM must never
// be mutated by us (ProseMirror owns it and typing breaks), so highlighting
// works off text extraction + client rects and draws in our own overlay.

export interface TextSegment {
  readonly node: Text;
  readonly start: number;
}

export interface ExtractedText {
  readonly segments: readonly TextSegment[];
  readonly text: string;
}

const BLOCK_TAGS = new Set([
  "P",
  "DIV",
  "LI",
  "UL",
  "OL",
  "BLOCKQUOTE",
  "PRE",
  "H1",
  "H2",
  "H3",
]);

export function findComposer(): HTMLElement | null {
  return (
    document.querySelector<HTMLElement>(
      'div.ProseMirror[contenteditable="true"]'
    ) ?? document.querySelector<HTMLElement>('[contenteditable="true"]')
  );
}

/**
 * Flatten the composer to plain text the way the model will see it (blocks
 * separated by newlines), remembering which text node each offset came from
 * so spans can be mapped back to on-screen rectangles.
 */
export function extractComposerText(root: HTMLElement): ExtractedText {
  const segments: TextSegment[] = [];
  let text = "";

  const visit = (node: Node): void => {
    if (node instanceof Text) {
      segments.push({ node, start: text.length });
      text += node.data;
      return;
    }
    if (!(node instanceof HTMLElement)) {
      return;
    }
    if (node.tagName === "BR") {
      text += "\n";
      return;
    }
    if (
      BLOCK_TAGS.has(node.tagName) &&
      text.length > 0 &&
      !text.endsWith("\n")
    ) {
      text += "\n";
    }
    for (const child of Array.from(node.childNodes)) {
      visit(child);
    }
  };

  for (const child of Array.from(root.childNodes)) {
    visit(child);
  }
  return { text, segments };
}

export function rectsForSpan(
  extracted: ExtractedText,
  span: { readonly start: number; readonly end: number }
): DOMRect[] {
  const rects: DOMRect[] = [];
  for (const segment of extracted.segments) {
    const segmentStart = segment.start;
    const segmentEnd = segmentStart + segment.node.data.length;
    const start = Math.max(span.start, segmentStart);
    const end = Math.min(span.end, segmentEnd);
    if (start >= end || !segment.node.isConnected) {
      continue;
    }
    const range = document.createRange();
    range.setStart(segment.node, start - segmentStart);
    range.setEnd(segment.node, end - segmentStart);
    rects.push(...Array.from(range.getClientRects()));
  }
  return rects;
}
