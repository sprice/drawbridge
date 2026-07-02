# Rampart for Claude

A Chrome (MV3) extension that pseudonymizes PII in your claude.ai messages
using [Rampart](https://github.com/nationaldesignstudio/rampart) — a 14.7 MB
on-device model plus deterministic recognizers. Real values never leave your
machine: Claude sees stable placeholder tokens like `[GIVEN_NAME_1]`, and the
extension restores the real values locally when replies render.

## How it works

```text
you type            →  content.js scans the composer (debounced), highlights
                       detected PII, shows the "N will be protected" chip
you hit send        →  page.js (MAIN world) intercepts the fetch to claude.ai's
                       completion endpoint and swaps the prompt for the
                       protect()-ed version — this covers edits and retries too
claude replies      →  content.js watches streamed messages and rehydrates
                       placeholder tokens back to real values, locally
```

- `background.js` — service worker; creates the offscreen document and routes
  messages.
- `offscreen.js` — hosts the Rampart model (transformers.js → ONNX Runtime,
  WebGPU with WASM fallback) and one `ChatGuard` per conversation. The model
  downloads from HuggingFace once at install time and is cached locally after
  that.
- `dist/ort/` — the ONNX Runtime wasm binaries, bundled because MV3 forbids
  fetching executable code from CDNs.

## Develop

```sh
pnpm install
pnpm build        # or: pnpm dev (watch mode)
pnpm check        # typecheck + lint (ultracite/biome)
pnpm format       # apply lint fixes + formatting
```

## Load in Chrome

1. `pnpm build`
2. Open `chrome://extensions`, enable Developer mode
3. "Load unpacked" → select the `dist/` folder
4. Visit claude.ai. The model (14.7 MB) downloads in the background on
   install; the popup shows its status.

## Settings (popup)

- **Protect messages on claude.ai** — master toggle.
- **Block sending if the scan fails** — fail-closed (default on): if the model
  can't scan a message within 20 s, the send is blocked and a banner explains
  why, rather than silently sending raw text.

## Honest limitations

- Rampart is alpha, ~98.4% recall — a first line of defense, not a guarantee.
- Text only: attachments, images, and screenshots are not scanned.
- The placeholder↔value table lives in memory in the offscreen document. After
  a browser restart, old conversations render placeholders as-is (the values
  are unrecoverable by design — they never left the device).
- claude.ai's DOM and API paths change; the selectors in `src/content/` are
  the maintenance surface. Enforcement (`page.ts`) fails closed by default.

## Roadmap

- Click a highlight → per-entity popover (allow once / always allow)
- Persist session tables (needs an export/import API upstream)
- Paste interception with a review banner
- Per-entity-type toggles in the popup
