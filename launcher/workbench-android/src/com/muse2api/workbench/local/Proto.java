package com.muse2api.workbench.local;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * protobuf 手写编解码 + Noise 之上的服务帧协议，对照 Python muse_protocol.py：
 *   chunk 帧 {1:chunk_id u64, 2:index, 3:total, 4:分片字节}
 *     → service 请求 {1:service(daemon=0 时省略), 2:frame}
 *       frame {1:stream_id, 2:app 请求}
 *         app 请求 {1:verb, 2:path, 3:header{name,value}*, 4:body, 5:true}
 *   service 响应 {1:frame}，frame {1:stream_id, 3:response{1:status,3:body,
 *     4:end_body} | 4:body_chunk{1:body,2:end_body} | 5:reset{1:code,2:reason}}
 */
final class Proto {
    private Proto() {
    }

    static final int MAX_NOISE_CHUNK = 60000;
    static final int SERVICE_DAEMON = 0;
    static final int SERVICE_SENTINEL = 1;

    // ---------- protobuf 基础 ----------

    static final class Writer {
        private final ByteArrayOutputStream buf = new ByteArrayOutputStream();

        private void varint(long v) {
            long x = v;
            while ((x & ~0x7FL) != 0) {
                buf.write((int) ((x & 0x7F) | 0x80));
                x >>>= 7;
            }
            buf.write((int) x);
        }

        Writer uint(int field, long v) {
            varint(((long) field << 3) | 0);
            varint(v);
            return this;
        }

        Writer bool(int field, boolean v) {
            return uint(field, v ? 1 : 0);
        }

        Writer bytes(int field, byte[] v) {
            varint(((long) field << 3) | 2);
            varint(v.length);
            buf.write(v, 0, v.length);
            return this;
        }

        Writer string(int field, String v) {
            return bytes(field, v.getBytes(StandardCharsets.UTF_8));
        }

        byte[] finish() {
            return buf.toByteArray();
        }
    }

    static final class Field {
        final int number;
        final long intValue;
        final byte[] bytesValue; // 非 length-delimited 时为 null

        Field(int number, long intValue, byte[] bytesValue) {
            this.number = number;
            this.intValue = intValue;
            this.bytesValue = bytesValue;
        }
    }

    static List<Field> decode(byte[] buf) throws Exception {
        List<Field> out = new ArrayList<Field>();
        int[] pos = new int[]{0};
        while (pos[0] < buf.length) {
            long key = readVarint(buf, pos);
            int fieldNo = (int) (key >>> 3);
            int wire = (int) (key & 7);
            if (fieldNo == 0) {
                throw new Exception("pb: field 0");
            }
            if (wire == 0) {
                out.add(new Field(fieldNo, readVarint(buf, pos), null));
            } else if (wire == 2) {
                long n = readVarint(buf, pos);
                if (n < 0 || pos[0] + n > buf.length) {
                    throw new Exception("pb: truncated bytes");
                }
                byte[] v = new byte[(int) n];
                System.arraycopy(buf, pos[0], v, 0, (int) n);
                pos[0] += (int) n;
                out.add(new Field(fieldNo, 0, v));
            } else if (wire == 1) {
                pos[0] = Math.min(pos[0] + 8, buf.length);
            } else if (wire == 5) {
                pos[0] = Math.min(pos[0] + 4, buf.length);
            } else {
                throw new Exception("pb: unsupported wire " + wire);
            }
        }
        return out;
    }

    private static long readVarint(byte[] buf, int[] pos) throws Exception {
        long res = 0;
        int shift = 0;
        while (true) {
            if (pos[0] >= buf.length) {
                throw new Exception("pb: truncated varint");
            }
            int b = buf[pos[0]++] & 0xFF;
            res |= (long) (b & 0x7F) << shift;
            if ((b & 0x80) == 0) {
                return res;
            }
            shift += 7;
            if (shift > 63) {
                throw new Exception("pb: varint overflow");
            }
        }
    }

    static Field get(List<Field> fields, int number) {
        for (Field f : fields) {
            if (f.number == number) {
                return f;
            }
        }
        return null;
    }

    private static long intOr(List<Field> fields, int number, long fallback) {
        Field f = get(fields, number);
        return f == null ? fallback : f.intValue;
    }

    private static byte[] bytesOr(List<Field> fields, int number) {
        Field f = get(fields, number);
        return f == null || f.bytesValue == null ? new byte[0] : f.bytesValue;
    }

    // ---------- 请求构造 ----------

    static byte[] buildAppRequest(String verb, String path, byte[] body) {
        if (body == null) {
            body = new byte[0];
        }
        Writer app = new Writer().string(1, verb).string(2, path);
        app.bytes(3, new Writer().string(1, "Accept-Encoding")
                .string(2, "identity").finish());
        if (!"GET".equals(verb) || body.length > 0) {
            app.bytes(3, new Writer().string(1, "content-type")
                    .string(2, "application/json").finish());
        }
        if (body.length > 0) {
            app.bytes(4, body);
        }
        return app.bool(5, true).finish();
    }

    static byte[] buildServiceRequest(long streamId, int service,
                                      String verb, String path, byte[] body) {
        byte[] frame = new Writer().uint(1, streamId)
                .bytes(2, buildAppRequest(verb, path, body)).finish();
        Writer w = new Writer();
        if (service != 0) { // daemon=0 时省略 field 1，按协议约定
            w.uint(1, service);
        }
        return w.bytes(2, frame).finish();
    }

    /** 切成明文 chunk 帧（加密前）。chunk_id 为随机 u64。 */
    static List<byte[]> chunkServiceRequest(byte[] serviceReq) {
        long chunkId = 0;
        byte[] rnd = Noise.randomBytes(8);
        for (int i = 0; i < 8; i++) {
            chunkId |= (long) (rnd[i] & 0xFF) << (8 * i);
        }
        return chunkServiceRequest(serviceReq, chunkId, MAX_NOISE_CHUNK);
    }

    static List<byte[]> chunkServiceRequest(byte[] serviceReq, long chunkId,
                                            int maxChunk) {
        int total = Math.max(1, (serviceReq.length + maxChunk - 1) / maxChunk);
        List<byte[]> out = new ArrayList<byte[]>();
        for (int i = 0; i < total; i++) {
            int from = i * maxChunk;
            int to = Math.min(serviceReq.length, from + maxChunk);
            byte[] part = new byte[to - from];
            System.arraycopy(serviceReq, from, part, 0, part.length);
            out.add(new Writer().uint(1, chunkId).uint(2, i).uint(3, total)
                    .bytes(4, part).finish());
        }
        return out;
    }

    // ---------- 响应解析 ----------

    static final class StreamEvent {
        String kind; // response | body_chunk | reset
        long streamId;
        int status = 200;
        byte[] body = new byte[0];
        boolean endBody;
        long code;
        String reason = "";
    }

    /** 按 chunk_id 重组分片；完整后返回 service 响应明文，未完整返回 null。 */
    static final class ChunkAssembler {
        private final Map<Long, Map<Long, byte[]>> parts =
                new HashMap<Long, Map<Long, byte[]>>();

        byte[] feedPlainFrame(byte[] plain) throws Exception {
            List<Field> nf = decode(plain);
            long chunkId = intOr(nf, 1, 0);
            long idx = intOr(nf, 2, 0);
            long total = intOr(nf, 3, 1);
            if (total == 0) {
                total = 1;
            }
            byte[] part = bytesOr(nf, 4);
            if (total <= 1) {
                return part;
            }
            Map<Long, byte[]> entry = parts.get(chunkId);
            if (entry == null) {
                entry = new HashMap<Long, byte[]>();
                parts.put(chunkId, entry);
            }
            entry.put(idx, part);
            if (entry.size() < total) {
                return null;
            }
            parts.remove(chunkId);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            for (long i = 0; i < total; i++) {
                byte[] p = entry.get(i);
                if (p != null) {
                    out.write(p, 0, p.length);
                }
            }
            return out.toByteArray();
        }
    }

    static StreamEvent parseServiceResponse(byte[] whole) throws Exception {
        List<Field> sr = decode(whole);
        Field sfField = get(sr, 1);
        if (sfField == null || sfField.bytesValue == null) {
            return null;
        }
        List<Field> sf = decode(sfField.bytesValue);
        StreamEvent ev = new StreamEvent();
        ev.streamId = intOr(sf, 1, 0);
        Field r = get(sf, 3);
        if (r != null && r.bytesValue != null) {
            List<Field> rf = decode(r.bytesValue);
            ev.kind = "response";
            long status = intOr(rf, 1, 200);
            ev.status = (int) (status == 0 ? 200 : status);
            ev.body = bytesOr(rf, 3);
            Field end = get(rf, 4);
            ev.endBody = end != null && end.intValue != 0;
            return ev;
        }
        Field bc = get(sf, 4);
        if (bc != null && bc.bytesValue != null) {
            List<Field> bf = decode(bc.bytesValue);
            ev.kind = "body_chunk";
            ev.body = bytesOr(bf, 1);
            Field end = get(bf, 2);
            ev.endBody = end != null && end.intValue != 0;
            return ev;
        }
        Field rst = get(sf, 5);
        if (rst != null && rst.bytesValue != null) {
            List<Field> rf = decode(rst.bytesValue);
            ev.kind = "reset";
            ev.code = intOr(rf, 1, 0);
            ev.reason = new String(bytesOr(rf, 2), StandardCharsets.UTF_8);
            return ev;
        }
        return null;
    }
}
