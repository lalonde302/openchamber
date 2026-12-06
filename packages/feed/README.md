# @openchamber/feed

Served at `/feed.html` by every OpenChamber server. The app has no entry point in the OpenChamber UI; open or bookmark `feed.html` for the server you want.

The OpenChamber feed: a vertical card feed over your own work. Cards come from your OpenCode sessions, your pending forms, generated suggestions, replies to your comments, notes you write (some of which start an OpenCode session), and videos uploaded to an allowlisted Supabase bucket. A card's update is generated on demand with the Small Model chain you configured.

This package is private and ships inside `@openchamber/web`. Web build stages `server/` into `packages/web/server/feed-generated/`, and web's Vite build compiles `ui/` through the `@openchamber/feed` alias. Nothing here is published to npm.

See [server/DOCUMENTATION.md](server/DOCUMENTATION.md) for the card rules, the wire contract, and the ownership boundaries.

## Layout

- `server/`: card rules, store, routes, delegator, trace, prompts.
- `ui/`: the feed surface, mounted by `packages/web/feed.html` and `packages/web/src/feed-main.tsx`, and by the standalone app through `packages/web/feed-desktop.html` and `packages/web/src/feed-desktop-main.tsx`.

`FeedApp` accepts a `fetcher` and resolvers for card pictures, videos, and posters. The web surface keeps its defaults; the standalone app passes a bridge that sends feed requests through its main process and streams media from its own protocol. See `packages/feed-desktop/DOCUMENTATION.md` for that boundary.

## Deploy

`scripts/deploy-feed.sh` rebuilds the web assets, stages them for the feed daemon on port 3212, restarts that instance, and starts the saved `feed-main` Cloudflare tunnel. The public hostname comes from the tunnel profile. Supabase settings and the UI password stay in `~/.config/openchamber/feed-supabase.env`; the script never prints them.

Run `./scripts/deploy-feed.sh --dry-run` to see the plan and `--skip-build` to restage an existing build. Publishing asks for confirmation, or takes `--yes` in a non-interactive shell. It replaces the active tunnel on that port, so coordinate with anyone using a connect link.
