package com.muse2api.workbench.local;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Noise_XX_25519_AESGCM_SHA256 自研实现（Noise Protocol Framework 规范）。
 *
 * XX 模式三段握手：
 *   -&gt; e
 *   &lt;- e, ee, s, es
 *   -&gt; s, se
 * 之后 Split 出收发两把 CipherState，nonce 为 96 位：
 * 高 32 位全零 + 低 64 位小端计数器（每方向从 0 递增），
 * AES-256-GCM，tag 16 字节。HKDF/HMAC-SHA256 按规范：
 * MixKey 用 HKDF(salt=ck, ikm) 出两段；prologue 为空但仍 MixHash 一次。
 *
 * 客户端只用 initiator；responder 一并实现，仅供自测双端互通验证
 * （以及将来本地联调），不参与线上路径。
 */
final class Noise {
    private Noise() {
    }

    static final String PROTOCOL_NAME = "Noise_XX_25519_AESGCM_SHA256";
    private static final SecureRandom RANDOM = new SecureRandom();

    static byte[] randomBytes(int n) {
        byte[] b = new byte[n];
        RANDOM.nextBytes(b);
        return b;
    }

    // ---------- 基础原语 ----------

    static byte[] sha256(byte[]... parts) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            for (byte[] p : parts) {
                md.update(p);
            }
            return md.digest();
        } catch (Exception e) {
            throw new IllegalStateException("SHA-256 不可用", e);
        }
    }

    static byte[] hmacSha256(byte[] key, byte[] data) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return mac.doFinal(data);
        } catch (Exception e) {
            throw new IllegalStateException("HmacSHA256 不可用", e);
        }
    }

    /** Noise HKDF：salt=ck、info 为空，输出 numOutputs 段各 32 字节。 */
    static byte[][] hkdf(byte[] salt, byte[] ikm, int numOutputs) {
        byte[] tempKey = hmacSha256(salt, ikm);
        byte[][] out = new byte[numOutputs][];
        byte[] prev = new byte[0];
        for (int i = 0; i < numOutputs; i++) {
            byte[] data = Arrays.copyOf(prev, prev.length + 1);
            data[prev.length] = (byte) (i + 1);
            out[i] = hmacSha256(tempKey, data);
            prev = out[i];
        }
        return out;
    }

    /** AES-256-GCM 加密，nonce = 32 位零 + 64 位小端计数器。 */
    static byte[] aesGcmEncrypt(byte[] key, long counter, byte[] ad, byte[] plain) {
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"),
                    new GCMParameterSpec(128, nonce(counter)));
            if (ad != null && ad.length > 0) {
                cipher.updateAAD(ad);
            }
            return cipher.doFinal(plain);
        } catch (Exception e) {
            throw new IllegalStateException("AES-GCM 加密失败", e);
        }
    }

    static byte[] aesGcmDecrypt(byte[] key, long counter, byte[] ad, byte[] cipherText)
            throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"),
                new GCMParameterSpec(128, nonce(counter)));
        if (ad != null && ad.length > 0) {
            cipher.updateAAD(ad);
        }
        return cipher.doFinal(cipherText);
    }

    private static byte[] nonce(long counter) {
        byte[] n = new byte[12];
        for (int i = 0; i < 8; i++) {
            n[4 + i] = (byte) (counter >>> (8 * i));
        }
        return n;
    }

    // ---------- CipherState / SymmetricState ----------

    static final class CipherState {
        private byte[] key; // null = 未设密钥（明文透传）
        private long n;

        void initializeKey(byte[] k) {
            key = k == null ? null : k.clone();
            n = 0;
        }

        boolean hasKey() {
            return key != null;
        }

        byte[] encryptWithAd(byte[] ad, byte[] plain) {
            if (key == null) {
                return plain.clone();
            }
            byte[] out = aesGcmEncrypt(key, n, ad, plain);
            n++;
            return out;
        }

        byte[] decryptWithAd(byte[] ad, byte[] cipherText) throws Exception {
            if (key == null) {
                return cipherText.clone();
            }
            byte[] out = aesGcmDecrypt(key, n, ad, cipherText);
            n++;
            return out;
        }
    }

    static final class SymmetricState {
        private byte[] h;
        private byte[] ck;
        final CipherState cipher = new CipherState();

        void initializeSymmetric(String protocolName) {
            byte[] name = protocolName.getBytes(StandardCharsets.UTF_8);
            if (name.length <= 32) {
                h = Arrays.copyOf(name, 32);
            } else {
                h = sha256(name);
            }
            ck = h.clone();
            cipher.initializeKey(null);
        }

        void mixHash(byte[] data) {
            h = sha256(h, data);
        }

        void mixKey(byte[] ikm) {
            byte[][] out = hkdf(ck, ikm, 2);
            ck = out[0];
            cipher.initializeKey(Arrays.copyOf(out[1], 32));
        }

        byte[] encryptAndHash(byte[] plain) {
            byte[] cipherText = cipher.encryptWithAd(h, plain);
            mixHash(cipherText);
            return cipherText;
        }

        byte[] decryptAndHash(byte[] cipherText) throws Exception {
            byte[] plain = cipher.decryptWithAd(h, cipherText);
            mixHash(cipherText);
            return plain;
        }

        CipherState[] split() {
            byte[][] out = hkdf(ck, new byte[0], 2);
            CipherState c1 = new CipherState();
            c1.initializeKey(Arrays.copyOf(out[0], 32));
            CipherState c2 = new CipherState();
            c2.initializeKey(Arrays.copyOf(out[1], 32));
            return new CipherState[]{c1, c2};
        }
    }

    // ---------- XX 握手状态机（initiator + responder） ----------

    static final class Handshake {
        private final boolean initiator;
        private final byte[] staticPriv;
        private final byte[] staticPub;
        private byte[] ephemeralPriv;
        private byte[] ephemeralPub;
        private byte[] remoteStaticPub;
        private byte[] remoteEphemeralPub;
        private final SymmetricState sym = new SymmetricState();
        private int step; // 已处理的消息数 0..3
        private CipherState sendCipher;
        private CipherState recvCipher;

        Handshake(boolean initiator, byte[] staticPrivateKey) {
            this.initiator = initiator;
            this.staticPriv = staticPrivateKey == null
                    ? randomBytes(32) : staticPrivateKey.clone();
            this.staticPub = X25519.publicKey(this.staticPriv);
            sym.initializeSymmetric(PROTOCOL_NAME);
            sym.mixHash(new byte[0]); // prologue 为空，仍按规范 MixHash 一次
            // XX 无 pre-message 公钥
        }

        boolean isComplete() {
            return step >= 3;
        }

        byte[] remoteStaticPublic() {
            return remoteStaticPub == null ? null : remoteStaticPub.clone();
        }

        /** 写下一条握手消息（payload 可为空）。 */
        byte[] writeMessage(byte[] payload) {
            if (payload == null) {
                payload = new byte[0];
            }
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            if (initiator && step == 0) {
                // -> e
                writeEphemeral(out);
            } else if (!initiator && step == 1) {
                // <- e, ee, s, es
                writeEphemeral(out);
                sym.mixKey(X25519.dh(ephemeralPriv, remoteEphemeralPub)); // ee
                writeBytes(out, sym.encryptAndHash(staticPub));           // s
                sym.mixKey(X25519.dh(staticPriv, remoteEphemeralPub));    // es
            } else if (initiator && step == 2) {
                // -> s, se
                writeBytes(out, sym.encryptAndHash(staticPub));           // s
                sym.mixKey(X25519.dh(staticPriv, remoteEphemeralPub));    // se
            } else {
                throw new IllegalStateException("Noise 握手写序错误 step=" + step
                        + " initiator=" + initiator);
            }
            writeBytes(out, sym.encryptAndHash(payload));
            step++;
            if (step == 3) {
                finishSplit();
            }
            return out.toByteArray();
        }

        /** 读一条握手消息，返回其中的 payload。 */
        byte[] readMessage(byte[] message) throws Exception {
            int[] pos = new int[]{0};
            if (!initiator && step == 0) {
                // -> e
                remoteEphemeralPub = readBytes(message, pos, 32);
                sym.mixHash(remoteEphemeralPub);
            } else if (initiator && step == 1) {
                // <- e, ee, s, es
                remoteEphemeralPub = readBytes(message, pos, 32);
                sym.mixHash(remoteEphemeralPub);
                sym.mixKey(X25519.dh(ephemeralPriv, remoteEphemeralPub)); // ee
                remoteStaticPub = sym.decryptAndHash(readBytes(message, pos, 48)); // s
                sym.mixKey(X25519.dh(ephemeralPriv, remoteStaticPub));    // es
            } else if (!initiator && step == 2) {
                // -> s, se
                remoteStaticPub = sym.decryptAndHash(readBytes(message, pos, 48)); // s
                sym.mixKey(X25519.dh(ephemeralPriv, remoteStaticPub));    // se
            } else {
                throw new IllegalStateException("Noise 握手读序错误 step=" + step
                        + " initiator=" + initiator);
            }
            byte[] rest = Arrays.copyOfRange(message, pos[0], message.length);
            byte[] payload = sym.decryptAndHash(rest);
            step++;
            if (step == 3) {
                finishSplit();
            }
            return payload;
        }

        private void writeEphemeral(java.io.ByteArrayOutputStream out) {
            ephemeralPriv = randomBytes(32);
            ephemeralPub = X25519.publicKey(ephemeralPriv);
            writeBytes(out, ephemeralPub);
            sym.mixHash(ephemeralPub);
        }

        private void finishSplit() {
            CipherState[] pair = sym.split();
            if (initiator) {
                sendCipher = pair[0];
                recvCipher = pair[1];
            } else {
                sendCipher = pair[1];
                recvCipher = pair[0];
            }
        }

        private static void writeBytes(java.io.ByteArrayOutputStream out, byte[] b) {
            out.write(b, 0, b.length);
        }

        private static byte[] readBytes(byte[] msg, int[] pos, int n) throws Exception {
            if (pos[0] + n > msg.length) {
                throw new Exception("Noise 握手消息过短");
            }
            byte[] out = Arrays.copyOfRange(msg, pos[0], pos[0] + n);
            pos[0] += n;
            return out;
        }

        // ---------- 传输阶段 ----------

        byte[] encrypt(byte[] plain) {
            if (!isComplete()) {
                throw new IllegalStateException("Noise 握手未完成");
            }
            return sendCipher.encryptWithAd(new byte[0], plain);
        }

        byte[] decrypt(byte[] cipherText) throws Exception {
            if (!isComplete()) {
                throw new IllegalStateException("Noise 握手未完成");
            }
            return recvCipher.decryptWithAd(new byte[0], cipherText);
        }
    }
}
