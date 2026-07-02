# Drawbridge

A Chrome (MV3) extension that pseudonymizes PII in your messages to AI chat
sites before they leave the browser — powered by
[Rampart](https://github.com/nationaldesignstudio/rampart), a 14.7 MB
on-device model plus deterministic recognizers. Real values never leave your
machine: the site sees stable placeholder tokens like `[GIVEN_NAME_1]`, and
Drawbridge restores the real values locally when replies render.

**Supported sites:** claude.ai (first surface — the architecture is
site-agnostic; see "Adding a site" below).

## How it works

```text
you type            →  content.js scans the composer (debounced), highlights
                       detected PII, shows the "N will be protected" chip
you hit send        →  page.js (MAIN world) intercepts the site's message
                       fetch and swaps the prompt for the protect()-ed
                       version — this covers edits and retries too
the assistant replies →  content.js watches streamed messages and rehydrates
                       placeholder tokens back to real values, locally
```

- `background.js` — service worker; creates the offscreen document and routes
  messages.
- `offscreen.js` — hosts the Rampart model (transformers.js → ONNX Runtime,
  WebGPU with WASM fallback) and one `ChatGuard` per conversation. The model
  downloads from HuggingFace once at install time and is cached locally after
  that.
- `src/sites/` — site adapters. Everything site-specific (composer selector,
  message endpoints, conversation IDs) lives here; the rest of the extension
  is site-agnostic.
- `dist/ort/` — the ONNX Runtime wasm binaries, bundled because MV3 forbids
  fetching executable code from CDNs.

## Adding a site

1. Write an adapter in `src/sites/<site>.ts` implementing `SiteAdapter`
   (see `src/sites/types.ts`): how to find the composer, which endpoints
   carry outbound messages, how to extract/rewrite the prompt, and how to
   derive a conversation ID.
2. Register it in `src/sites/index.ts`.
3. Add the site's origin to `host_permissions` and both `content_scripts`
   matches in `public/manifest.json`.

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
4. Visit a supported site. The model (14.7 MB) downloads in the background on
   install; the popup shows its status.

## Settings (popup)

- **Protect messages on supported sites** — master toggle.
- **Block sending if the scan fails** — fail-closed (default on): if the model
  can't scan a message within 20 s, the send is blocked and a banner explains
  why, rather than silently sending raw text.

## Honest limitations

- Rampart is alpha, ~98.4% recall — a first line of defense, not a guarantee.
- Text only: attachments, images, and screenshots are not scanned.
- The placeholder↔value table lives in memory in the offscreen document. After
  a browser restart, old conversations render placeholders as-is (the values
  are unrecoverable by design — they never left the device).
- Host sites change their DOM and API paths; the adapters in `src/sites/` are
  the maintenance surface. Enforcement (`page.ts`) fails closed by default.

## Roadmap

- Click a highlight → per-entity popover (allow once / always allow)
- More site adapters (ChatGPT, Gemini)
- Persist session tables (needs an export/import API upstream)
- Paste interception with a review banner
- Per-entity-type toggles in the popup
