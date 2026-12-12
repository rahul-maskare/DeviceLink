# DeviceLink — Parts 1–4 (pairing, auto-reconnect, status, notifications/ring, location)

Live site: https://rahul-maskare.github.io/DeviceLink/

## What changed in this update

### 1. Connection system — root cause found and fixed
**The actual bug:** in the auto-reconnect relay code, once the website published an
offer, nothing ever timed out if the phone never answered. The session sat in
`'pairing'` state permanently — which is exactly why the UI could get stuck on
"Connecting…" forever, why refresh/reopen looked like it "didn't reconnect" (it was
still silently waiting on the very first dead attempt), and why nothing ever retried.

**The fix** (`web/js/session.js`, `web/js/backoff.js`):
- Every offer attempt now has a 20-second watchdog. If no valid answer arrives, it
  ends cleanly with a real reason and schedules a retry with increasing backoff
  (`Backoff` class, capped, jittered) — never a fixed infinite wait, never silent.
- **Force reconnect now** is a new `forceReconnect()` function that properly cancels
  any stale/in-flight attempt (via a cancellation flag checked at every resumption
  point — see below), forces the relay socket itself to reconnect immediately
  instead of waiting out its own backoff, and starts exactly one fresh attempt.
- **A genuine overlap bug was found and fixed during testing**: calling
  `forceReconnect()` while a previous attempt was still mid-flight (awaiting crypto
  signing or the MQTT publish) used to leave that old attempt's retry loop running
  independently, orphaned, fighting the new one — visible as a rapid "restarted"
  ping-pong. Fixed with a `cancelled` flag on each watcher, checked after every
  `await` inside `offerNow()`, so a superseded attempt quietly stops instead of
  continuing to run.
- The website UI now shows "Retrying soon…" with a real countdown instead of a bare
  "Connecting…" that never changes.

### 2. Parts 2, 3, 4 — implemented
All of these run over the same already-connected, encrypted DataChannel — no new
servers, no new permissions beyond what each feature needs.

- **Part 2 (status/info):** the phone sends battery %, charging state, network type
  and Wi-Fi SSID, storage used, model/Android version, and its current permission
  state every 30 seconds while connected. The website's device card has a
  **Details** panel showing all of this, plus a local activity/connection history
  (paired, connected, disconnected, notifications sent, ring events, tracking
  events) kept in `localStorage`, capped at 150 entries per device.
- **Part 3 (notifications + ring):** a composer (title, message, Normal/Important)
  on the website sends a notification shown on the phone, with a delivery
  acknowledgment and history. **Ring phone** plays the phone's alarm sound at max
  volume (restoring the original volume afterward) with a persistent, visible
  notification and an on-screen **STOP**, stoppable from either side.
- **Part 4 (live location, on-demand):** **Track location** on the website sends a
  request; the phone always shows an approval dialog first — no auto-grant, ever —
  requesting the OS location permission if it hasn't been granted yet. Once
  approved, it starts a `location`-typed foreground service, with a visible
  on-phone indicator and its own Stop button, and streams fixes to the website,
  shown on a Leaflet + OpenStreetMap map (vendored locally, no CDN dependency).
  Stopping from either side ends it and clears the indicator.

## Honest test results

**58 automated tests pass** across 10 files, run in plain Node — including, notably,
tests that **found two real bugs before you would have hit them**:
1. The disabled-button logic (`disabled: cond ? null : 'disabled'`) silently always
   disabled the button, because the shared `h()` DOM helper didn't skip `null`
   attributes. Fixed, and now covered by a real-DOM (jsdom) regression test.
2. The overlapping-reconnect-attempts bug described above, caught by a real
   integration test that drives `forceReconnect()` against a fake relay and fake
   WebRTC stack and watches the actual timing over ~23 real seconds.

Run them (one test needs jsdom — run `npm install` once first; the other nine need nothing):
```bash
npm install   # only needed for tests/details.test.mjs (jsdom)
node tests/backoff.test.mjs            # retry/backoff math
node tests/reconnect-logic.test.mjs    # the stuck-forever bug, proven fixed (~23s)
node tests/force-reconnect.test.mjs    # no duplicate/overlapping attempts (~23s)
node tests/details.test.mjs            # Parts 2-4 UI, real DOM (jsdom)
node tests/protocol-contract.test.mjs  # web <-> phone message field names match
node tests/codec.test.mjs tests/interop.test.mjs tests/mqtt.test.mjs tests/relay.test.mjs tests/code-pairing.test.mjs
```

**What is NOT tested here, honestly:** this sandbox has no Android SDK and no
access to the live public relay (`broker.emqx.io`), so the actual Kotlin compile
and a real end-to-end connection between a real browser and a real phone have not
been run. Every Kotlin file's braces/parens were re-verified balanced (a bug in my
own checker script falsely flagged one file over a Kotlin char-literal edge case —
caught and fixed in the checker, not the source). Please run the manual test
checklist below on real devices and tell me what you see; if the Actions build
fails, send me the log.

## Manual test checklist (please run these on your two real devices)
- [ ] Pair a phone (QR or code) — should still work exactly as before.
- [ ] Refresh the website while connected — should drop and then reconnect within
      a few seconds with no clicks.
- [ ] Close the browser tab, reopen it later — same: reconnects automatically.
- [ ] Turn off the phone's Wi-Fi/data for 30s, turn it back on — should recover on
      its own within the retry window (watch the badge go Online → Retrying →
      Online).
- [ ] Click **Force reconnect now** — should work and not get stuck.
- [ ] Close the phone app entirely — the website should show "Retrying soon…",
      never a frozen "Connecting…", and never crash.
- [ ] Open a device's **Details** panel — battery/network/storage/model/permissions
      should appear within ~30s of connecting.
- [ ] Send a notification — should appear on the phone almost immediately, with
      delivery shown in the history.
- [ ] Tap **Ring phone** — phone should ring at max volume with a visible STOP;
      stopping from either side should work and restore the original volume.
- [ ] Tap **Track location** — phone must show an approval dialog (never silent);
      approving should show a live-updating marker on the website's map; Stop
      should work from either side.

## Deploy
Same as before: push to `main`, Actions → Build APK → install. See `android/`
for the Studio project if you'd rather build locally.
