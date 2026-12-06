#!/usr/bin/env bash
# Build the feed, stage the web assets for the 3212 daemon, and publish through
# the saved Cloudflare tunnel profile. Credentials stay in the env file; this
# script never prints them.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="$REPO_DIR/packages/web/bin/cli.js"
DIST_DIR="$REPO_DIR/packages/web/dist"
STAGE_ROOT="${TMPDIR:-/tmp}"
STAGE_DIR="${OPENCHAMBER_FEED_DIST_DIR:-${STAGE_ROOT%/}/opencode/feed-web-dist}"
PORT="${OPENCHAMBER_FEED_PORT:-3212}"
PROFILE="${OPENCHAMBER_FEED_TUNNEL_PROFILE:-feed-main}"
ENV_FILE="${OPENCHAMBER_FEED_ENV_FILE:-$HOME/.config/openchamber/feed-supabase.env}"

DRY_RUN=0
ASSUME_YES=0
SKIP_BUILD=0

usage() {
  cat <<'EOF'
Usage: scripts/deploy-feed.sh [options]

Build and publish the feed to the host in the saved tunnel profile.

Options:
  --dry-run     Print the plan without building, restarting, or publishing
  --yes         Apply without asking for confirmation
  --skip-build  Restage the existing packages/web/dist without rebuilding
  --help        Show this help

Overrides: OPENCHAMBER_FEED_DIST_DIR, OPENCHAMBER_FEED_PORT,
  OPENCHAMBER_FEED_TUNNEL_PROFILE, OPENCHAMBER_FEED_ENV_FILE,
  OPENCHAMBER_FEED_HOST.
EOF
}

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --yes) ASSUME_YES=1 ;;
    --skip-build) SKIP_BUILD=1 ;;
    --help|-h) usage; exit 0 ;;
    *) fail "Unknown option: $arg" ;;
  esac
done

for tool in bun node curl; do
  command -v "$tool" >/dev/null 2>&1 || fail "Missing required command: $tool"
done
[[ -f "$CLI" ]] || fail "Missing OpenChamber CLI: $CLI"
[[ -f "$ENV_FILE" ]] || fail "Missing feed env file: $ENV_FILE"

# The profile is the source of truth for the public host. Its token stays
# redacted in this output; only the hostname is read.
PROFILE_HOST="$(node "$CLI" tunnel profile show --name "$PROFILE" --json | node -e '
  let raw = "";
  process.stdin.on("data", (chunk) => { raw += chunk; });
  process.stdin.on("end", () => {
    try {
      const json = JSON.parse(raw);
      if (typeof json.profile?.hostname === "string") process.stdout.write(json.profile.hostname);
      else process.exit(1);
    } catch {
      process.exit(1);
    }
  });
')" || fail "No saved tunnel profile named $PROFILE"
HOST="${OPENCHAMBER_FEED_HOST:-$PROFILE_HOST}"

# Required by the 3212 daemon. Sourcing exports them for the restart below;
# none of these values are printed.
set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a
PROJECT_REF="${OPENCHAMBER_FEED_SUPABASE_PROJECT_REF:-}"
BUCKET="${OPENCHAMBER_FEED_SUPABASE_BUCKET:-}"
SECRET="${OPENCHAMBER_FEED_SUPABASE_WEBHOOK_SECRET:-}"
[[ "$PROJECT_REF" =~ ^[a-z]{20}$ ]] || fail "OPENCHAMBER_FEED_SUPABASE_PROJECT_REF in $ENV_FILE is missing or malformed."
[[ -n "$BUCKET" ]] || fail "OPENCHAMBER_FEED_SUPABASE_BUCKET in $ENV_FILE is empty."
(( ${#SECRET} >= 16 )) || fail "OPENCHAMBER_FEED_SUPABASE_WEBHOOK_SECRET in $ENV_FILE is too short."

printf 'Feed deploy target: https://%s (port %s, tunnel profile %s)\n' "$HOST" "$PORT" "$PROFILE"
printf 'Build: %s\n' "$([[ $SKIP_BUILD -eq 1 ]] && printf 'skip (use existing dist)' || printf 'bun run build:web')"
printf 'Stage: %s -> %s\n' "$DIST_DIR" "$STAGE_DIR"
printf 'Then: restart instance %s and start tunnel %s\n' "$PORT" "$PROFILE"

if [[ $DRY_RUN -eq 1 ]]; then
  printf 'Dry run only. Nothing was changed.\n'
  exit 0
fi

if [[ $ASSUME_YES -ne 1 ]]; then
  if [[ -t 0 ]]; then
    read -r -p "Publish to https://$HOST/feed.html? [y/N] " answer
    [[ "$answer" == [yY]* ]] || { printf 'Cancelled.\n'; exit 0; }
  else
    fail "Non-interactive shell. Pass --yes to publish."
  fi
fi

if [[ $SKIP_BUILD -eq 0 ]]; then
  printf 'Building web assets...\n'
  (cd "$REPO_DIR" && bun run build:web)
fi
[[ -f "$DIST_DIR/feed.html" ]] || fail "Missing built feed at $DIST_DIR/feed.html"

FEED_HTML="$(<"$DIST_DIR/feed.html")"
[[ "$FEED_HTML" =~ assets/feed-[A-Za-z0-9_-]+\.js ]] || fail "Could not find the feed entry asset in $DIST_DIR/feed.html"
LOCAL_ASSET="${BASH_REMATCH[0]}"

printf 'Staging feed assets...\n'
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR"
cp -R "$DIST_DIR/." "$STAGE_DIR/"

export OPENCHAMBER_DIST_DIR="$STAGE_DIR"
if node "$CLI" status --json | FEED_PORT="$PORT" node -e '
  let raw = "";
  process.stdin.on("data", (chunk) => { raw += chunk; });
  process.stdin.on("end", () => {
    try {
      const json = JSON.parse(raw);
      const port = Number(process.env.FEED_PORT);
      process.exit(json.instances?.some((item) => item.port === port && item.runtime === "cli") ? 0 : 1);
    } catch {
      process.exit(1);
    }
  });
'; then
  printf 'Restarting OpenChamber on port %s...\n' "$PORT"
  node "$CLI" restart --port "$PORT" --json
else
  [[ -n "${OPENCHAMBER_UI_PASSWORD:-}" ]] || fail "No instance on port $PORT and no OPENCHAMBER_UI_PASSWORD in $ENV_FILE."
  printf 'Starting OpenChamber on port %s...\n' "$PORT"
  node "$CLI" serve --port "$PORT" --ui-password "$OPENCHAMBER_UI_PASSWORD" --json
fi

printf 'Starting tunnel profile %s...\n' "$PROFILE"
# The CLI JSON carries a one-time connect URL. Keep it out of the log.
TUNNEL_RESULT="$(node "$CLI" tunnel start --port "$PORT" --profile "$PROFILE" --json)"
node -e '
  let raw = "";
  process.stdin.on("data", (chunk) => { raw += chunk; });
  process.stdin.on("end", () => {
    try {
      process.exit(JSON.parse(raw).status === "ok" ? 0 : 1);
    } catch {
      process.exit(1);
    }
  });
' <<<"$TUNNEL_RESULT" || fail "Tunnel $PROFILE did not report success."
printf 'Tunnel %s is active at https://%s\n' "$PROFILE" "$HOST"

printf 'Checking https://%s/feed.html...\n' "$HOST"
REMOTE_HTML="$(curl -fsS --max-time 20 "https://$HOST/feed.html")"
grep -Fq "$LOCAL_ASSET" <<<"$REMOTE_HTML" || fail "https://$HOST/feed.html does not serve $LOCAL_ASSET yet"
printf 'Deployed %s to https://%s/feed.html\n' "$LOCAL_ASSET" "$HOST"
