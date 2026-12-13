# DeviceLink — Parts 1–4

Live site: https://rahul-maskare.github.io/DeviceLink/

## IMPORTANT: if your deployed site still shows "NOT BUILT YET" for Parts 2-4
That means the site is still running OLDER code. Pushing this zip's contents to
your repo's `main` branch and letting the "Deploy website" Action run is what
makes any of this take effect — nothing changes on the live site until that
push happens. Same for the APK: run the "Build APK" Action again afterward.

## This update: a second real relay bug found and fixed, plus your other requests

### 1. Connection reliability — a genuine second root-cause bug found
The previous update added a 20s timeout/retry (fixing the "stuck on Connecting
forever" bug). Testing *that* fix for real exposed a **second, separate bug**:
calling `forceReconnect()` — or even an ordinary network drop — could close the
previous WebSocket in a way that re-fired its *own* stale `onclose` handler,
which called the reconnect logic a second time and corrupted which broker it
tried next, sometimes looping back to a broken connection. Fixed by detaching
the old socket's event handlers before closing it. **Also added:** a second,
independent free public MQTT broker (`broker.hivemq.com`) with automatic
failover if the first one is slow or unreachable — relying on exactly one
public test broker was a real fragility risk — plus a live "Relay connection"
status line in Settings so a failure is visible instead of silent.

If your site is still stuck after deploying this and confirming the "Relay
connection" line in Settings shows it's connected, that would point to
something specific to your network (e.g. a firewall blocking WebSocket ports
8083/8084/8884) — tell me exactly what that Settings line says and I can
narrow it down further.

### 2. Location: asks once, not every time (your choice, remembered)
The phone's approval dialog now has a **"Remember my choice for this site"**
checkbox, checked by default. Approve once with it checked, and that site can
request your location again without asking — until you tap **Reset** next to
that site in the app, which makes it ask again. Tracking now also prefers the
most precise provider available: Android's FUSED provider (GPS + network +
sensors combined, Android 12+) first, then GPS, then network — never silently
settling for coarse location when you granted fine permission.

### 3. Website UI: Details are now a popup, with separate tabbed sections
Clicking **Details** on a device card now opens a modal popup (matching the
pairing dialog's style) with five separate tabs — **Status**, **Notifications**,
**Ring**, **Location**, **Activity** — instead of one long inline panel.

### 4. Map hardening
Still Leaflet + OpenStreetMap (free, no API key, no account, vendored locally
— no CDN dependency to go down). Hardened the init sequence: it now waits for
the popup to actually be laid out before measuring the map container (a
`<dialog>` only has real dimensions once open), retries sizing several times
over the first second, and shows a visible error message if the tile server
is unreachable instead of a silently blank box.

## Honest test results
**107 automated tests pass** across 11 files. This round's testing again found
real bugs before you would have hit them in production:
- The relay double-failover bug above (`tests/mqtt-failover.test.mjs`).
- Several of my own test *fixtures* had gaps (a fake WebSocket that never fired
  `onopen`, a fake tile layer missing `.on()`, jsdom needing
  `pretendToBeVisual` for `requestAnimationFrame`) — each one surfaced as a
  clear failure, was diagnosed by reading the actual code rather than guessing,
  and fixed in the test, not papered over.

```bash
npm install                            # once, for jsdom (tests/details.test.mjs only)
node tests/mqtt-failover.test.mjs      # the new relay bug, proven fixed
node tests/details.test.mjs            # popup/tabs UI, real DOM
node tests/protocol-contract.test.mjs  # web <-> phone message fields match
node tests/backoff.test.mjs tests/reconnect-logic.test.mjs tests/force-reconnect.test.mjs
node tests/codec.test.mjs tests/interop.test.mjs tests/mqtt.test.mjs tests/relay.test.mjs tests/code-pairing.test.mjs
```

**Still not testable here, honestly:** no Android SDK and no access to the live
brokers in this sandbox, so the Kotlin compile and a real phone-to-browser
connection haven't run. All 7 Kotlin files' braces/parens were re-verified
balanced by hand after every edit.

## Manual test checklist (please run on your real devices after deploying)
- [ ] Confirm the Features tab now shows Parts 2-4 as IMPLEMENTED (if it still
      says NOT BUILT YET, the deploy didn't take — see the note at the top).
- [ ] Settings → "Relay connection" shows "Connected to wss://...".
- [ ] Refresh the site while connected → reconnects within a few seconds.
- [ ] Close/reopen the tab later → reconnects with no clicks.
- [ ] Force reconnect now → works, no stuck state.
- [ ] Tap Details → popup opens with 5 tabs; switching tabs works.
- [ ] Send a notification → arrives on the phone; shows delivered in Activity.
- [ ] Ring phone → rings at max volume with visible STOP on both sides.
- [ ] Track location → phone shows the approval dialog with the Remember
      checkbox; approve once, Stop, then request again — should NOT ask again.
      Tap Reset on the phone, request again — should ask again.
- [ ] The live map in the Location tab shows a moving marker with real tiles.

## Deploy
`git add . && git commit -m "..." && git push`, then Actions → Build APK.
