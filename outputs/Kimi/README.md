# Kimi outreach inbox

## Try the workflow

Run `run-demo.cmd` on Windows, or run `node app.mjs` from this directory with Node 24. Open http://127.0.0.1:4173. The application has no npm dependencies. Demo mode uses two fictional stores, simulated WhatsApp delivery, and simulated Sheet updates.

Select a ready store, send the opening message, and enter **Iya, benar.** as a simulated store reply. Kimi introduces herself. Enter **Proyek apa ya?** to move the conversation into live chat. The operator can then send a manual text reply. The demo introduction is sample copy. Live mode requires your approved wording.

**Start eligible outreach** sends one opening immediately, then processes one eligible recipient per interval. **Pause outreach** stops new openings after any in-flight operation finishes. Restarting the service leaves the queue paused. Operators may also start one conversation individually. A silent store receives no follow-up.

## Connect an internal pilot

The inbox shows which stores responded and labels interest after Kimi’s introduction. Clear interest and questions add messages to **Needs your help**. Click the count to filter the queue. Sending an operator reply or selecting **Mark help handled** clears the earlier items for that store. A later qualifying message brings the store back into the queue. The labels use Indonesian and English text matching, with ambiguous replies marked **Interest unclear**.

1. Use Node 24 for the Kimi server and OpenWA bridge. Run one application process per persistent data directory and one bridge per sending account. Put live data on a backed-up volume. The application uses SQLite for message history, pending inbound events, contact updates and handoffs. Set `KIMI_DATA` to an absolute path to choose that directory.
2. The connected Store spreadsheet has new columns **Kimi Eligible** and **Contacted At**, plus a **Kimi Contact Log** tab. For the first test, add an internal test row on the Store tab with its name, a country-code phone number stored as plain text, and `Yes` in Kimi Eligible. Review existing outreach and recipient permission before marking a row eligible. Use international numbers, for example a number starting with +62. Duplicate phone numbers, ambiguous national formats, and missing names are skipped. Blank eligibility prevents outreach. A store already marked contacted cannot receive another opening.
3. Enable the Google Sheets API for a service account and give its email Editor access to this spreadsheet. Keep its JSON key outside the application folder in a restricted location. Supply the file path in the pilot configuration. Codex's interactive Google Drive connection is separate from this standalone server's credentials.
4. Connect OpenWA and Baileys to the same dedicated WhatsApp test account. Use your existing deployments. For an Express gateway, mount the included adapter after JSON body parsing:

```js
import { mountKimiSend } from './baileys-route.mjs';
mountKimiSend(app, () => currentAuthenticatedSocket, process.env.BAILEYS_TOKEN);
```

Use the actual socket accessor from your host. Set BAILEYS_SEND_URL to this route, for example http://127.0.0.1:3001/kimi/send on the same machine. An existing gateway may instead accept the contract `POST {to,text,clientMessageId}` with bearer auth, returning a real `messageId` or `key.id` after submission. Disable middle-layer POST retries. The supplied route submits immediately. The app never retries an uncertain WhatsApp submission.

5. Attach the inbound bridge after creating your authenticated OpenWA client:

```js
import { attachKimiInbox } from './openwa-bridge.mjs';
await attachKimiInbox(client, {
  url: 'http://127.0.0.1:4174/hooks/openwa',
  token: process.env.OPENWA_TOKEN,
  database: '/your/persistent/directory/kimi-inbox.sqlite'
});
```

Choose a path valid on the gateway host. If your gateway emits privacy-preserving sender IDs such as @lid, supply `resolvePhone` as an async function using your deployment's verified contact mapping. It must return a verified phone-based chat ID. The bridge retains unmapped events for resolution. Groups and self-authored events are filtered. Events received by the bridge survive an app outage. For periods when OpenWA itself was offline, configure the installed OpenWA version's missed-message replay and verify it with the handset.

6. Copy `pilot.env.example` to a private location, enter the credential paths, shared tokens, a strong operator password, approved Indonesian introduction, and comma-separated internal test numbers (full +country-code form). Keep `OUTREACH_SCOPE=internal`. Start with `node --env-file="path/to/pilot.env" app.mjs` and open http://127.0.0.1:4174. Sign in as `operator`. Click **Import store list**. The service listens on loopback. For remote operators or gateways, put it behind your organization's authenticated HTTPS reverse proxy, preserve its Host header and set `PUBLIC_HOST` to the exact public hostname. Restrict access to the gateway and operate a single sender per account. The included operator login is shared.
7. Select the internal row and send the opening. Verify the handset receives it once, a real gateway message ID exists, and the matching Store row displays its contact time. Answer yes, check the introduction on the handset, then send another reply. Verify **Live chat · Automation disabled**, send a manual operator reply, and confirm it arrives. Restart each gateway and replay an event to verify deduplication. Check a wrong number, an opt-out, and a failed Sheet sync. Only after successful handset testing, switch to `OUTREACH_SCOPE=production` to allow explicitly eligible store rows and deliberately start the queue.

## Sheet updates and exceptions

After Baileys accepts the opening, Kimi commits the timestamp in SQLite and writes the number and UTC timestamp to the contact log. The Store column displays the first matching log timestamp using its phone-number lookup. Keep the contact-log headers and the formula in Store!O1. Sorting the source list cannot redirect a log entry to a different store. Confirmed contact means gateway acceptance, not handset delivery.

Failed Sheet writes appear as **retry**. Kimi retries every 30 seconds, independently of sending. An uncertain gateway result appears in **Needs review**. Verify the sender's WhatsApp transcript, then select **Verified sent** or **Verified failed**. Verified failures leave the timestamp blank. A conversation under review stays with a human after reconciliation.

Clear positive identity responses trigger the configured introduction. Ambiguous responses enter human review. The application uses a conservative Indonesian/English confirmation matcher. The first reply after the introduction transfers to the operator, including non-text messages represented by their message type. Explicit opt-outs suppress further sending. This version provides manual text chat. It has no automated materials, follow-ups or LLM dependency.

## Verification

Run `node --test workflow.test.mjs` for the local workflow suite. The demo and tests use simulated delivery. The installed account pairing, gateway versions, permissions and handset delivery need the internal pilot above.

