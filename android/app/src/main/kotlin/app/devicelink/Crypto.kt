package app.devicelink

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.util.zip.Deflater
import java.util.zip.Inflater
import kotlin.math.abs

/** A verified offer from the website. */
class Offer(val pk: String, val ts: Long, val site: String, val sdp: String)

object Crypto {
    private const val KS = "AndroidKeyStore"
    private const val FLAGS = Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP

    fun b64(b: ByteArray): String = Base64.encodeToString(b, FLAGS)
    fun unb64(s: String): ByteArray = Base64.decode(s, FLAGS)
    fun sha256(b: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(b)
    fun sha256hex(s: String): String = sha256(s.toByteArray()).joinToString("") { "%02x".format(it) }
    fun fp(pk: String): String = sha256hex(pk).take(12).chunked(4).joinToString("-")
    fun alias(sitePk: String) = "dl_" + sha256hex(sitePk).take(16)

    /** Same derivation as web/js/session.js pairTopic()/pairId() — must match exactly on both sides. */
    fun pairId(sitePk: String, phonePk: String): String = sha256hex("$sitePk|$phonePk").take(24)

    fun sas(webPk: String, phonePk: String): String {
        val d = sha256("$webPk|$phonePk".toByteArray())
        val n = ((d[0].toLong() and 255) shl 24) or ((d[1].toLong() and 255) shl 16) or
            ((d[2].toLong() and 255) shl 8) or (d[3].toLong() and 255)
        return (n % 1000000).toString().padStart(6, '0')
    }

    private fun keyStore() = KeyStore.getInstance(KS).apply { load(null) }

    /** Creates (once) this phone's key pair for one paired site, stored in the Android Keystore. Returns its public key. */
    fun ensureKey(alias: String): String {
        val ks = keyStore()
        if (!ks.containsAlias(alias)) {
            val g = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KS)
            g.initialize(
                KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
                    .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256).build()
            )
            g.generateKeyPair()
        }
        return rawPub(ks.getCertificate(alias).publicKey as ECPublicKey)
    }

    fun deleteKey(alias: String) { try { keyStore().deleteEntry(alias) } catch (_: Exception) {} }

    private fun fixed32(n: BigInteger): ByteArray {
        val b = n.toByteArray()
        return when {
            b.size == 32 -> b
            b.size > 32 -> b.copyOfRange(b.size - 32, b.size)
            else -> ByteArray(32).also { b.copyInto(it, 32 - b.size) }
        }
    }

    private fun rawPub(k: ECPublicKey): String {
        val o = ByteArray(65); o[0] = 4
        fixed32(k.w.affineX).copyInto(o, 1)
        fixed32(k.w.affineY).copyInto(o, 33)
        return b64(o)
    }

    private fun derToRaw(der: ByteArray): ByteArray {
        var i = 2
        if ((der[1].toInt() and 0x80) != 0) i = 2 + (der[1].toInt() and 0x7f)
        require(der[i] == 2.toByte())
        val rl = der[i + 1].toInt() and 0xff
        val r = der.copyOfRange(i + 2, i + 2 + rl); i += 2 + rl
        require(der[i] == 2.toByte())
        val sl = der[i + 1].toInt() and 0xff
        val s = der.copyOfRange(i + 2, i + 2 + sl)
        return fixed32(BigInteger(1, r)) + fixed32(BigInteger(1, s))
    }

    private fun rawToDer(raw: ByteArray): ByteArray {
        require(raw.size == 64)
        fun part(b: ByteArray): ByteArray { val n = BigInteger(1, b).toByteArray(); return byteArrayOf(2, n.size.toByte()) + n }
        val r = part(raw.copyOfRange(0, 32)); val s = part(raw.copyOfRange(32, 64))
        val len = r.size + s.size
        val head = if (len < 128) byteArrayOf(0x30, len.toByte()) else byteArrayOf(0x30, 0x81.toByte(), len.toByte())
        return head + r + s
    }

    /** Signs with the Keystore key; output is raw r||s (same format as WebCrypto). */
    fun sign(alias: String, text: String): String {
        val key = keyStore().getKey(alias, null) as PrivateKey
        val s = Signature.getInstance("SHA256withECDSA")
        s.initSign(key); s.update(text.toByteArray())
        return b64(derToRaw(s.sign()))
    }

    fun verify(pk: String, sig: String, text: String): Boolean = try {
        val raw = unb64(pk)
        require(raw.size == 65 && raw[0] == 4.toByte())
        val params = AlgorithmParameters.getInstance("EC").apply { init(ECGenParameterSpec("secp256r1")) }
            .getParameterSpec(ECParameterSpec::class.java)
        val pt = ECPoint(BigInteger(1, raw.copyOfRange(1, 33)), BigInteger(1, raw.copyOfRange(33, 65)))
        val key = KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(pt, params))
        val s = Signature.getInstance("SHA256withECDSA")
        s.initVerify(key); s.update(text.toByteArray())
        s.verify(rawToDer(unb64(sig)))
    } catch (_: Exception) { false }

    fun pack(o: JSONObject): String {
        val d = Deflater(Deflater.BEST_COMPRESSION, true)
        d.setInput(o.toString().toByteArray()); d.finish()
        val out = ByteArrayOutputStream(); val buf = ByteArray(1024)
        while (!d.finished()) out.write(buf, 0, d.deflate(buf))
        d.end()
        return "DL1." + b64(out.toByteArray())
    }

    fun unpack(text: String): JSONObject {
        val t = text.trim()
        require(t.startsWith("DL1.")) { "That is not a DeviceLink code." }
        val inf = Inflater(true)
        inf.setInput(unb64(t.substring(4)))
        val out = ByteArrayOutputStream(); val buf = ByteArray(2048)
        while (!inf.finished()) {
            val n = inf.inflate(buf)
            if (n == 0 && (inf.needsInput() || inf.needsDictionary())) break
            out.write(buf, 0, n)
            require(out.size() < 200_000) { "Code too large." }
        }
        inf.end()
        return JSONObject(String(out.toByteArray()))
    }

    /** Parses and verifies an offer code. Throws IllegalArgumentException with a user-readable message. */
    fun parseOffer(code: String): Offer {
        val o = try { unpack(code) } catch (e: IllegalArgumentException) { throw e } catch (e: Exception) {
            throw IllegalArgumentException("The code is damaged. Scan it again.")
        }
        require(o.optInt("v") == 1 && o.optString("k") == "offer") { "This is not an offer code from the website." }
        val pk = o.optString("pk"); val sig = o.optString("sig"); val site = o.optString("site", "site")
        val ts = o.optLong("ts"); val sdp = o.optString("sdp")
        require(pk.isNotEmpty() && sig.isNotEmpty() && sdp.isNotEmpty()) { "Offer is incomplete." }
        require(verify(pk, sig, listOf("DLOFFER", ts, site, sdp).joinToString("\n"))) { "Offer signature is invalid." }
        require(abs(System.currentTimeMillis() - ts) < 30 * 60_000L) { "This offer has expired. Reopen the pairing window on the website." }
        return Offer(pk, ts, site, sdp)
    }
}
