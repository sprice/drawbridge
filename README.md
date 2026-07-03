# Drawbridge

A Chrome (MV3) extension that pseudonymizes PII in your messages to AI chat
sites before they leave the browser — powered by
[Rampart](https://github.com/nationaldesignstudio/rampart), a 14.7 MB
on-device model plus deterministic recognizers. Real values never leave your
machine: the site sees stable placeholder tokens like `[GIVEN_NAME_1]`, and
Drawbridge restores the real values locally when replies render.

**Supported sites:** claude.ai (first surface — the architecture is
site-agnostic; see "Adding a site" below).

As you type, detected PII is highlighted and the chip shows what will be
protected on send:

![Drawbridge highlighting a name in the claude.ai composer, with a "2 items protected" chip](docs/composer.png)

Your sent message keeps the placeholder tokens — the site only ever received
those — while the assistant's reply is restored to the real values on your
device:

![A sent message showing placeholder tokens, with the assistant's reply revealed to the real name](docs/conversation.png)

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

These are known gaps, not surprises — a privacy tool should be explicit about
what it does *not* cover:

- **Alpha model.** Rampart is ~98.4% recall — a first line of defense, not a
  guarantee. Roughly 1 in 60 entities can slip through.
- **Text messages only.** The composer's typed text is scanned. Attachments,
  file uploads, and pasted content that claude.ai turns into an uploaded file
  travel through separate endpoints the guard does not rewrite, so PII in an
  attachment leaves unprotected. Images and screenshots are never scanned.
- **Enforcement covers `fetch` only.** The guard wraps `window.fetch`. If a
  site ever sends a message via `XMLHttpRequest`, `sendBeacon`, a WebSocket, or
  a worker, that path is not intercepted. (claude.ai uses `fetch` today.)
- **The page is trusted.** Interception runs in the page's MAIN world and talks
  to the extension over `window.postMessage`, which other scripts on the page
  can observe or forge. Drawbridge cannot protect you on a compromised page.
  See the trust-boundary note in `src/content/bridge.ts`.
- **Session tables are in-memory.** The placeholder↔value map lives only in the
  offscreen document (never persisted — real values never touch disk). After a
  browser restart or extension update, a continued conversation starts a fresh
  map, so historical placeholder tokens may render with the wrong value or stay
  as raw `[TOKEN_N]`. Reload the tab for a clean slate.
- **Model integrity is not pinned.** The weights are fetched from HuggingFace
  at install with no revision pin or hash check; the ORT wasm runtime *is*
  bundled locally (MV3-compliant). A tampered model would degrade contextual
  detection silently, though local heuristics (SSN, credit card, email, IP,
  URL) still apply.
- **Degraded mode.** If the model can't load, only structured-PII heuristics
  run (SSN, credit card, email, IP, URL). Names, addresses, and **phone
  numbers** are model-only and are missed. In this state the composer chip
  shows "limited — model offline" and, if you have "block sending if the scan
  fails" on (the default), sends are blocked rather than sent with partial
  coverage. Turn that setting off to send with heuristics-only protection.
- **Adapters are the maintenance surface.** Host sites change their DOM and API
  paths; `src/sites/` needs updating when they do. Enforcement fails closed by
  default (unreadable or unrecognized message bodies block the send).

## Roadmap

- Click a highlight → per-entity popover (allow once / always allow)
- More site adapters (ChatGPT, Gemini)
- Persist session tables (needs an export/import API upstream)
- Paste interception with a review banner
- Per-entity-type toggles in the popup
