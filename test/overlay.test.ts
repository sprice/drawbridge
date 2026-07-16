import assert from "node:assert/strict";
import test from "node:test";
import { CHIP_COLORS } from "../src/content/overlay.ts";

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((index) =>
    Number.parseInt(hex.slice(index, index + 2), 16)
  );
  const linear = channels.map((channel) => {
    const value = channel / 255;
    return value <= 0.040_45 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return (
    0.2126 * (linear[0] ?? 0) +
    0.7152 * (linear[1] ?? 0) +
    0.0722 * (linear[2] ?? 0)
  );
}

function contrast(background: string, color: string): number {
  const backgroundLuminance = luminance(background);
  const colorLuminance = luminance(color);
  return (
    (Math.max(backgroundLuminance, colorLuminance) + 0.05) /
    (Math.min(backgroundLuminance, colorLuminance) + 0.05)
  );
}

test("all chip text colors exceed WCAG AA contrast in both themes", () => {
  for (const palette of Object.values(CHIP_COLORS)) {
    for (const [background, color] of Object.values(palette)) {
      assert.ok(
        contrast(background, color) >= 4.5,
        `${color} on ${background} does not meet WCAG AA`
      );
    }
  }
});
