# @openchamber/feed-desktop

A standalone Electron app for the OpenChamber feed. It is separate from the OpenChamber desktop shell: no sidebar entry, no local server, and no dependency on the OpenChamber instance that built it. The feed UI comes from `@openchamber/feed/ui`.

This package is private. Nothing here is published to npm.

## Connect to a server

Run `openchamber connect-url` on the OpenChamber server whose feed you want, then paste the printed `openchamber://connect?...` link into the app. The link carries a one-time pairing secret and a direct HTTP address; redeeming it issues a remote client token. The app stores that token with Electron `safeStorage`, and the renderer never receives it. Every feed request goes through the main process, which attaches the token and returns the response.

Relay-only links are refused: this app has no E2EE relay tunnel. Enterprise mode refuses every server unless an administrator pins its origin in the machine policy file. See [DOCUMENTATION.md](DOCUMENTATION.md).

## Development

```sh
bun run --cwd packages/feed-desktop dev      # bundle main, build the web UI, launch Electron
bun run --cwd packages/feed-desktop test
bun run --cwd packages/feed-desktop package  # build a private desktop installer
```

`build:web-assets` runs the web Vite build and stages `packages/web/dist` into `resources/feed-dist`, which the app serves through `openchamber-feed://app`.
