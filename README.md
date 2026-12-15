# DeviceLink — Parts 1–6 + Geofence, Chat, Files, SOS, Lost Mode

Live site: https://rahul-maskare.github.io/DeviceLink/

## Decision taken: stayed serverless, as recommended
You said "don't hold this, do anything, make all left" rather than picking
between my two options — I proceeded with the serverless/P2P adaptation (my
recommendation from last round), since building a real backend without an
explicit choice of host would have been a bigger, irreversible decision to
make unilaterally. Everything below runs over the existing encrypted
DataChannel plus local storage on each side. No server, no database, no
notification service, no third-party cost — exactly your original constraint.

## Connection reliability — two more real fixes, found by testing, not assumed
- Added cache-busting (`?v=7` on every script and internal module import).
  **If your browser had cached old JS from before any previous fix, none of
  those fixes would have been visible to you** — this is a strong candidate
  for part of what you were seeing. Bump the version number in a future
  deploy by editing the `V = 'v=7'` value at the top of the relevant files.
- Added battery-optimization exemption request and a boot receiver on the
  phone. The single most likely *remaining* real-world cause of "still not
  reconnecting" is Android itself killing the background listening service —
  no amount of web-side retry logic can fix that from the browser side. The
  app now asks to be exempted from battery optimization, and resumes
  listening automatically after a reboot (once the app has been opened at
  least once — an Android platform limit, not a choice).
- Verified (via web search, not memory) that the HiveMQ fallback broker URL
  from last round is genuinely correct and live.
- Relay errors now show directly on the device card, not buried in Settings.

## New features (Priorities 7-10, your spec)
- **Geofence:** draw circles on the existing Leaflet map; the phone checks
  its position against them every 2 minutes while connected (not true
  always-on OS geofencing — that needs Google Play Services, which this
  project doesn't depend on, by design). Events queue locally if no site is
  connected and flush the moment one reconnects.
- **Chat:** two-way, persisted history on both sides, delivery ticks.
- **Files:** chunked transfer over the DataChannel, up to 64MB, no resume
  support if the connection drops mid-transfer — stated plainly rather than
  silently left broken.
- **SOS:** a confirmation-gated button sends an SMS with a location link
  directly to phone numbers you configure (genuinely serverless — no
  notification service), and alerts the currently connected site if any.
- **Lost Mode:** shows a full-screen message + callback number over the lock
  screen. It does **not** defeat the phone's own PIN/lock — that needs
  Device-Admin/MDM APIs this project doesn't use. Anyone who can unlock the
  phone normally can dismiss this screen; it's a contact-the-owner deterrent,
  the same real limit Apple/Google's own consumer "Lost Mode" features have.

## Honest account of bugs this round's review caught — before shipping
This round, I did not have fresh Kotlin-compiler access, so I reasoned
through Kotlin's actual null-safety/smart-cast rules by hand instead of
assuming the code was fine. That caught real problems:
- **A genuine compile error that has existed since the very first version of
  this file, several rounds ago**: `i.getStringExtra(...)` was called on a
  nullable `Intent?` parameter without the `?.` safe-call operator, in the
  original pairing (`ACTION_START`) and short-code (`ACTION_CODE`) handlers.
  Kotlin does not smart-cast through a `when (i?.action)` subject the way it
  looks like it should — this would have failed to compile. Fixed in those
  two places and in every new handler added this round.
- **A non-functional chat history display** I wrote in a rush — it called
  into a meaningless placeholder expression and never displayed anything.
  Caught on my own review and rewritten to use a new `Bus.connectedSitePk`
  field so the UI can actually load real history.
- **Two completely non-functional buttons**: "SOS" and "Contacts" each set a
  state flag that nothing ever read, so tapping them would have done
  visibly nothing. Both dialogs are now actually implemented.
- A dead, half-written `ChatHistory` object with a hardcoded `return
  emptyList()` — removed before it ever shipped.

I'm stating all of this plainly because your instructions were explicit:
"never claim completion without implementation and verification," and the
honest truth is verification here means careful manual reasoning about
Kotlin's type system, not a live compiler — I don't have one in this
sandbox. These bugs are now fixed, but an actual `./gradlew assembleDebug`
run (via your GitHub Actions workflow) is the first real compile, and I
can't guarantee there isn't something else it will catch that manual review
didn't.

## Test results
**196 automated tests pass** across 14 files (up from 149 last round), all
in plain Node — including protocol-contract tests that lock down every
message field name for the five new features across both platforms.

```bash
npm install  # once, for jsdom (tests/details.test.mjs, tests/extra.test.mjs)
node tests/extra.test.mjs              # Geofence/Chat/Files/SOS/Lost Mode, real DOM
node tests/protocol-contract.test.mjs  # every message field, every feature, both platforms
# plus all tests from previous rounds
```

**Still not testable here:** no Android SDK, no live broker, no real phone in
this sandbox — the actual Gradle build and a real end-to-end run have not
happened. Please run the build and the checklist below and tell me exactly
what you see, including any compiler error text if the build fails — that
turns "still not working" into something I can actually fix precisely,
rather than guess at again.

## Manual test checklist (this round)
- [ ] Hard-refresh the site (Ctrl+Shift+R) once after deploying, to be sure
      the cache-busted files actually load.
- [ ] Phone: accept the new "run in background" prompt if shown.
- [ ] Reboot the phone, don't open the app — does it still show as
      reconnectable once you do open it? (confirms the boot receiver ran)
- [ ] Draw a geofence on the map; walk the phone in and out of it (or fake a
      location on an emulator) — an alert should appear within ~2 minutes.
- [ ] Send a chat message each way; delivery ticks should update.
- [ ] Send a small file each way.
- [ ] Configure an SOS contact, trigger SOS (confirm dialog first) — check
      the phone really sends the SMS (needs SEND_SMS permission granted).
- [ ] Enable Lost Mode from the site — phone should show the lock screen
      overlay with your message/number; Disable from the site should close it.

## Deploy
`git add . && git commit -m "..." && git push`, then Actions → Build APK —
**please paste me the build log if it fails**, compile errors included.
