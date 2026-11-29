---
name: launch-tunnel
description: Launch a password-protected tunnel for the local OpenChamber instance and report the public URL. Use when the user wants a shareable public URL without going through the settings UI manually.
---

# Launch Tunnel

Launches a tunnel to expose the local OpenChamber instance publicly with UI authentication enabled.

## When to use
- User wants a public URL for their running OpenChamber
- User wants to quickly share access without configuring the full settings UI
- User needs the URL returned to them directly

## Prerequisites
- OpenChamber server running locally (or this skill can start one)
- Tunnel provider installed: `cloudflared` (for Cloudflare) or `ngrok` (for ngrok)
- UI password must be set (tunnels require authentication)

## Default behavior
- Provider: `cloudflare`
- Mode: `quick` (ephemeral URL)
- Auto-starts instance if needed
- Generates UI password if none exists
- Reports public URL and password

## Steps

### 1. Check for running instance
```bash
openchamber status
# or
lsof -nP -iTCP -sTCP:LISTEN | grep -E ":(3000|3001|8080)"
```

### 2. Start tunnel
Use the CLI which handles auth requirements and instance management:

```bash
openchamber tunnel start --provider cloudflare --mode quick
```

Options:
- `--port <port>` - target specific instance
- `--qr` - display QR code
- `--json` - get machine-readable output
- `--provider ngrok --mode quick` - use ngrok instead

### 3. Report results
The CLI will output:
- Public URL (e.g., `https://xxx.trycloudflare.com`)
- UI password if auto-generated
- QR code (in interactive mode)
- Replay command for future use

## API alternative
If CLI not available, POST to `/api/openchamber/tunnel/start` on the running instance:

```json
{
  "provider": "cloudflare",
  "mode": "quick"
}
```

Requires UI password to be configured on the instance.

## Notes
- Quick tunnels give ephemeral URLs that change on restart
- For persistent URLs, use Cloudflare managed remote tunnels with a domain
- The UI password is required for all public tunnels - never start without it
- Only the OpenChamber UI is exposed; local OpenCode connections remain local
