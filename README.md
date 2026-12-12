# DeviceLink (Part 1: pairing + connection + auto-reconnect)

Live site: https://rahul-maskare.github.io/DeviceLink/

Free, consent-based device companion. `web/` is a static site (GitHub Pages).
`android/` is the Kotlin app. Devices connect directly with WebRTC.

## The one unavoidable manual step
Two devices that have never met cannot be linked without exchanging
something once — no app can skip this safely, because the alternative is
any stranger's website being able to discover any stranger's phone without
anyone's knowledge. So:

- **First time a phone meets a site:** either **scan the QR**, or **type the
  short code** shown next to it (e.g. `QG39-97JM`) into the app's "Enter
  the code shown on the website" field. Either way, the phone always shows
  an approval dialog with a key fingerprint before anything connects —
  nothing is ever auto-granted.
- **Every time after that:** open the website and open the phone app —
  they reconnect automatically, with no scanning, no code, no clicks.
- **Android limit, not a DeviceLink choice:** the app must be opened at
  least once after each install or reboot. Android does not allow an app
  to wake itself up in the background with zero user interaction.

## The short code, honestly
The typed code is a free, no-camera alternative to the QR — not a weaker
version of security. The website publishes the exact same signed offer it
would put in the QR, just addressed to a short, random, single-use topic
name on a free public relay instead of drawn as pixels. The phone still
independently verifies the signature and still shows the same approval
dialog with the site's key fingerprint before connecting; the code expires
in 10 minutes and is deleted the instant it's used, so it can't be reused
or left lying around.

## How automatic reconnect works
After first pairing, both sides remember each other's public key and
derive a shared, secret, per-pairing topic name (a hash of both keys) to
exchange a fresh signed offer/answer over the same free relay
(`broker.emqx.io`, no account, not run by you). It only ever sees sealed,
signed envelopes. If it's ever slow or blocked on your network, a manual
QR or code reconnect ("Force reconnect now") still works as a fallback.

## Deploy (already live for this repo)
1. Repo Settings → Pages → Source: **GitHub Actions** (already configured).
2. Actions tab → **Build APK** → Run workflow → download `DeviceLink-apk`.
   Or tag a release (`git tag v0.1.0 && git push --tags`) to attach it to a
   GitHub Release, which the site's "Get the Android app" button uses.
3. Install the APK on the phone (allow "install unknown apps" when asked).

Or build locally: open `android/` in Android Studio and press Run.

## Connect a phone to the site (either method)
1. Website: **Add device**. A QR and a short code both appear.
2. Phone: **Scan website QR**, *or* tap "Enter the code shown on the
   website" and type it. Check the fingerprint, **Pair**.
3. Both sides show the same 6-digit check code; the card turns **Online**.
That's the only manual pairing for that phone, ever. Close the tab, reopen
it later — it reconnects by itself.

## Tests (all run in plain Node, no live network needed)
```bash
node tests/codec.test.mjs         # crypto + QR round trip
node tests/interop.test.mjs       # web and phone crypto algorithms agree
node tests/mqtt.test.mjs          # MQTT packet framing
node tests/relay.test.mjs         # auto-reconnect offer/answer over a simulated relay
node tests/code-pairing.test.mjs  # short-code generation + pairing exchange, simulated relay
```
Not tested here (no Android SDK / no live network in this build
environment): an actual Kotlin compile, and an actual connection to
`broker.emqx.io`. Verify both on real devices; share the Actions log if the
build fails.

## Status
See the site's **Features** tab for what's IMPLEMENTED vs not yet built.
Only Part 1 (pairing + connection + auto-reconnect + typed code) is done.
