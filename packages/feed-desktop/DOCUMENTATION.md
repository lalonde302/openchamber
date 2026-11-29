# Feed desktop shell

## Ownership

This package owns the standalone Feed app's windows, custom protocol, pairing flow, credential storage, and IPC. The feed surface and its request shapes live in `packages/feed/ui`; shared chrome (theme, i18n, buttons) lives in `packages/ui`; the HTML entry is built by `packages/web/vite.config.ts` and staged into `resources/feed-dist`. No OpenChamber server runs in this app.

## Surfaces

| Runtime | Behavior |
|---|---|
| Web | `feed-desktop.html` renders a desktop-only message. No pairing, no token, no remote targeting. |
| OpenChamber Electron desktop | Unchanged. No feed entry point; `/feed.html` stays on its own server. |
| VS Code | No feed surface. |
| Hosted mobile | No feed surface. |
| Capacitor mobile | No feed surface. |
| Feed desktop app | Pairing link import, saved servers, feed cards, comments, media, and session links on connected servers. |

## Connection and auth

A pairing v2 link from `openchamber connect-url` on a target server is the only way to add a server. `pairing.mjs` parses the link, keeps direct `lan`/`tunnel` candidates, sorts them by priority, and redeems the one-time secret at `/api/client-auth/pairing/redeem` with `clientKind: 'desktop'`. It never sends the secret to a relay candidate or to a host not named by the link. The link's `dedupeKey` uses a stable install id so redeeming a new link reuses the same client record.

The redeem response's client token is stored by `credential-store.mjs` through safeStorage in `feed-servers.bin` under Electron's `userData`. The file holds origins, labels, timestamps, fingerprints, and ciphertext only. `safeStorage.isEncryptionAvailable()` is required; without it connecting is refused and no plaintext fallback exists. The renderer receives `{ servers, activeId, canStoreSecrets, enterprise }`, never a token.

`preload.mjs` exposes `window.__OPENCHAMBER_FEED_DESKTOP__` only on `openchamber-feed://app`. `feed:request` accepts a path, method, and body; `feed-request.mjs` permits only `/api/feed/*` GET/POST and attaches the bearer token in main. Card pictures use `openchamber-feed://app/media/<cardId>`; recording cards use `/media/<cardId>/video` and `/media/<cardId>/poster`. `main.mjs` fetches those bytes with the same token, forwards `Range` for video seeking, streams partial responses through `protocol.handle`, and never exposes a Supabase URL to the renderer. Session links open the connected server's `index.html` in the browser through `shell.openExternal`; no token is put in a URL.

## Enterprise boundary

`connection-policy.mjs` calls the same `readEnterprisePolicy` used by the OpenChamber server and VS Code extension. Outside enterprise mode any valid HTTP(S) server origin from a pairing link is allowed. In enterprise mode only origins in the file-only `allowedFeedServers` pin are allowed; an empty or broken policy allows none. The gate runs once when a link is redeemed, when a saved server is activated, and on every feed request or media fetch, so a policy change takes effect without a restart. The renderer is told only whether the mode is on and whether a pin exists; the policy file path and any error text stay in main unless surfaced through `enterprise.policyError`.

The standalone app sends card text and comments only to the server it is connected to. It does not send content to the model providers, relay, Jev, or any analytics service of its own. The connected OpenChamber server is still responsible for the work it does with that content under its own policy.

## Build and packaging

`bundle-main.mjs` bundles `entry.mjs`, `main.mjs`, and `preload.mjs` into `dist-bundle/`, leaving Electron and `@openchamber/web` external. `build-web-assets.mjs` runs the web build and copies its output to `resources/feed-dist`. `electron-builder.json` packages the private app as `com.openchamber.feed`; no publish target is configured. The app uses `openchamber-feed://app` for local UI and media, and the OpenChamber server needs no new CORS origin because main does the HTTP work.
