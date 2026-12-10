# Kimi WhatsApp outreach

Kimi tracks store conversations, sends opening messages through Baileys and checks WhatsApp history through OpenWA. The dashboard supports batches of up to ten stores with a named PIC, verified reply history and closed deals.

## Run the demo

Use Node.js 24. Run these commands from the repository root in PowerShell.

```powershell
node --test outputs/Kimi/*.test.mjs
$env:MODE = 'demo'
$env:PORT = '4190'
node outputs/Kimi/app.mjs
```

Open [the demo](http://127.0.0.1:4190/). The demo uses simulated stores and delivery. Stop it with Ctrl+C and close the demo shell.

## Restore the existing live installation

1. Install Chrome, Node.js 24 and the Codex CLI. Run `npm ci --prefix work/kimi-gateways`. Make the zstd executable available on PATH.
2. Restore the private configuration at `work/kimi-gateways/private-stores.env` from secure storage. See [configuration examples](outputs/Kimi/pilot.env.example). The existing live setup also uses `PILOT_LOCAL=1`, `CONTACTED_BATCH_FILE` pointing to the original enrollment JSON, and `KIMI_DATA` pointing to the absolute path of `work/kimi-gateways/private-pilot`. Use international digits for `KIMI_ACCOUNT` and the Google spreadsheet ID for `SHEET_ID`.
3. Restore the original enrollment file, the consistent SQLite backup as `private-pilot/internal.sqlite`, and any pending delivery queues before starting live outreach. Review machine-specific paths and store history. Keep private backups encrypted and outside Git.
4. Run `node outputs/start-kimi.mjs` in a fresh shell. Open the [dashboard](http://127.0.0.1:4173/), [OpenWA](http://127.0.0.1:4180/) and [Baileys](http://127.0.0.1:4181/). Link the dedicated WhatsApp account and verify history with **Sync only**.
5. **Contact next 10** starts a Codex CLI run using the signed-in Google Drive connector. It can send real messages. The hourly Store List status sync is a separate Codex scheduled task managed on the original device.

The repository contains source code and dependency versions. Local credentials, session files, databases, outreach logs and store lists require separate secure storage. See [the application guide](outputs/Kimi/README.md) for the demo and standalone pilot.
