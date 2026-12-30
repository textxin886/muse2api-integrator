package com.muse2api.workbench.local;

import java.math.BigInteger;

/**
 * X25519 纯 Java 实现（RFC 7748），Montgomery ladder + BigInteger。
 *
 * Android API 26 没有 XDH KeyAgreement（API 33+ 才有、桌面 JVM 11+ 才有），
 * 为保证同一份代码在 APK 与桌面 JVM 都能跑，这里自己实现。
 * 性能：255 步 ladder，每步几次 255 位模乘，实测单次毫秒级，
 * 一次握手 3 次 DH 完全可接受。
 * 注意：BigInteger 运算非常量时间；这里的私钥是每连接临时生成的
 * Noise 静态/临时密钥（非长期身份密钥），威胁模型下可接受。
 */
final class X25519 {
    private X25519() {
    }

    private static final BigInteger P =
            BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19));
    private static final BigInteger A24 = BigInteger.valueOf(121665);
    static final byte[] BASE_POINT = basePoint();

    private static byte[] basePoint() {
        byte[] b = new byte[32];
        b[0] = 9;
        return b;
    }

    private static BigInteger decodeLE(byte[] b) {
        byte[] be = new byte[b.length];
        for (int i = 0; i < b.length; i++) {
            be[i] = b[b.length - 1 - i];
        }
        return new BigInteger(1, be);
    }

    private static byte[] encodeLE(BigInteger v) {
        byte[] be = v.toByteArray();
        byte[] out = new byte[32];
        int n = Math.min(be.length, 32);
        for (int i = 0; i < n; i++) {
            out[i] = be[be.length - 1 - i];
        }
        return out;
    }

    /** RFC 7748 decodeScalar25519：clamp。 */
    private static BigInteger decodeScalar(byte[] k) {
        byte[] c = k.clone();
        c[0] &= (byte) 248;
        c[31] &= (byte) 127;
        c[31] |= (byte) 64;
        return decodeLE(c);
    }

    /** RFC 7748 decodeUCoordinate：小端，掩掉最高位。 */
    private static BigInteger decodeU(byte[] u) {
        byte[] c = u.clone();
        c[31] &= (byte) 127;
        return decodeLE(c).mod(P);
    }

    /**
     * X25519(scalar, u) 原始函数：返回 32 字节小端结果。
     * 输入为小阶点时结果可能全零，调用方（dh）负责拒绝。
     */
    static byte[] scalarMult(byte[] scalar, byte[] u) {
        if (scalar == null || scalar.length != 32 || u == null || u.length != 32) {
            throw new IllegalArgumentException("X25519 输入必须 32 字节");
        }
        BigInteger n = decodeScalar(scalar);
        BigInteger x1 = decodeU(u);
        BigInteger x2 = BigInteger.ONE;
        BigInteger z2 = BigInteger.ZERO;
        BigInteger x3 = x1;
        BigInteger z3 = BigInteger.ONE;
        int swap = 0;
        for (int t = 254; t >= 0; t--) {
            int bit = n.testBit(t) ? 1 : 0;
            swap ^= bit;
            if (swap == 1) {
                BigInteger tmp = x2; x2 = x3; x3 = tmp;
                tmp = z2; z2 = z3; z3 = tmp;
            }
            swap = bit;
            BigInteger a = x2.add(z2).mod(P);
            BigInteger aa = a.multiply(a).mod(P);
            BigInteger b = x2.subtract(z2).mod(P);
            BigInteger bb = b.multiply(b).mod(P);
            BigInteger e = aa.subtract(bb).mod(P);
            BigInteger c = x3.add(z3).mod(P);
            BigInteger d = x3.subtract(z3).mod(P);
            BigInteger da = d.multiply(a).mod(P);
            BigInteger cb = c.multiply(b).mod(P);
            BigInteger daPlusCb = da.add(cb).mod(P);
            BigInteger daMinusCb = da.subtract(cb).mod(P);
            x3 = daPlusCb.multiply(daPlusCb).mod(P);
            z3 = x1.multiply(daMinusCb.multiply(daMinusCb).mod(P)).mod(P);
            x2 = aa.multiply(bb).mod(P);
            z2 = e.multiply(aa.add(A24.multiply(e)).mod(P)).mod(P);
        }
        if (swap == 1) {
            BigInteger tmp = x2; x2 = x3; x3 = tmp;
            tmp = z2; z2 = z3; z3 = tmp;
        }
        BigInteger result = x2.multiply(z2.modInverse(P)).mod(P);
        return encodeLE(result);
    }

    /** 由私钥派生公钥。 */
    static byte[] publicKey(byte[] privateKey) {
        return scalarMult(privateKey, BASE_POINT);
    }

    /** DH 共享秘密；全零结果（对方小阶点）直接拒绝，对照 Noise 规范要求。 */
    static byte[] dh(byte[] privateKey, byte[] peerPublic) {
        byte[] shared = scalarMult(privateKey, peerPublic);
        boolean allZero = true;
        for (byte b : shared) {
            if (b != 0) {
                allZero = false;
                break;
            }
        }
        if (allZero) {
            throw new IllegalArgumentException("X25519 共享秘密为全零（对方公钥异常）");
        }
        return shared;
    }
}
