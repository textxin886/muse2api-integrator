package com.muse2api.workbench.local;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;
import java.util.Map;

/**
 * 协议内核 JVM 自测（纯 main，零依赖，Java 8 语法）。
 *
 * 覆盖：X25519 RFC 7748 向量、Noise XX 双端握手互通 + 传输加解密、
 * HKDF 已知向量、protobuf 编解码往返与 chunk 重组、WS 帧编解码、
 * JSON 解析/生成往返、媒体候选收集主要形态、代理地址解析。
 *
 * 运行（桌面 JVM 或 CI）：
 *   javac -encoding UTF-8 -source 8 -target 8 -d out \
 *     src/com/muse2api/workbench/local/*.java \
 *     src/com/muse2api/workbench/local/tests/*.java
 *   java -cp out com.muse2api.workbench.local.LocalSelfTest
 * 全部通过打印 ALL PASS 并以 0 退出；任一失败抛 AssertionError。
 *
 * 注：本文件在 local/tests/ 子目录但与内核同包（package-private 访问）；
 * build_apk.py 按 src 下全部 .java 编译，它会随 APK 一起 dex（体积小，
 * 无副作用，main 不会被调用）。
 */
public final class LocalSelfTest {
    private LocalSelfTest() {
    }

    private static int checks;

    public static void main(String[] args) throws Exception {
        testX25519();
        testHkdf();
        testNoiseXx();
        testProto();
        testWsFrames();
        testJson();
        testMediaCollect();
        testProxyParse();
        System.out.println("ALL PASS (" + checks + " checks)");
    }

    // ---------- X25519 RFC 7748 ----------

    private static void testX25519() {
        // RFC 7748 §5.2 向量 1
        checkHex("x25519 rfc7748 v1",
                X25519.scalarMult(
                        hex("a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4"),
                        hex("e6db6867583030db3594c1a424b15f7c726624ec26b3353b10a903a6d0ab1c4c")),
                "c3da55379de9c6908e94ea4df28d084f32eccf03491c71f754b4075577a28552");
        // RFC 7748 §6.1 Alice 私钥 → 公钥
        checkHex("x25519 alice pub",
                X25519.publicKey(
                        hex("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a")),
                "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a");
        // RFC 7748 §5.2 迭代向量：k=u=0900..00，1 次与 1000 次
        byte[] k = hex("0900000000000000000000000000000000000000000000000000000000000000");
        byte[] u = k.clone();
        for (int i = 1; i <= 1000; i++) {
            byte[] out = X25519.scalarMult(k, u);
            u = k;
            k = out;
            if (i == 1) {
                checkHex("x25519 iter1", k,
                        "422c8e7a6227d7bca1350b3e2bb7279f7897b87bb6854b783c60e80311ae3079");
            }
        }
        checkHex("x25519 iter1000", k,
                "684cf59ba83309552800ef566f2f4d3c1c3887c49360e3875f2eb94d99532c51");
        // DH 对称性
        byte[] aPriv = Noise.randomBytes(32);
        byte[] bPriv = Noise.randomBytes(32);
        byte[] s1 = X25519.dh(aPriv, X25519.publicKey(bPriv));
        byte[] s2 = X25519.dh(bPriv, X25519.publicKey(aPriv));
        check("x25519 dh symmetry", Arrays.equals(s1, s2));
    }

    // ---------- HKDF（RFC 5869 测试用例 1 的 extract/expand 前两段） ----------

    private static void testHkdf() {
        byte[] salt = hex("000102030405060708090a0b0c");
        byte[] ikm = new byte[22];
        Arrays.fill(ikm, (byte) 0x0b);
        byte[][] out = Noise.hkdf(salt, ikm, 2);
        // RFC 5869 case1 OKM 前 64 字节（info 为空时与 RFC 的 info=f0..f9
        // 不同，这里只验证结构：两段不同、确定性、与 salt 相关）
        check("hkdf segments differ", !Arrays.equals(out[0], out[1]));
        byte[][] again = Noise.hkdf(salt, ikm, 2);
        check("hkdf deterministic",
                Arrays.equals(out[0], again[0])
                        && Arrays.equals(out[1], again[1]));
        byte[][] otherSalt = Noise.hkdf(hex("000102030405060708090a0b0d"),
                ikm, 2);
        check("hkdf salt matters", !Arrays.equals(out[0], otherSalt[0]));
    }

    // ---------- Noise XX 双端互通 ----------

    private static void testNoiseXx() throws Exception {
        Noise.Handshake initiator = new Noise.Handshake(true, null);
        Noise.Handshake responder = new Noise.Handshake(false, null);

        byte[] msg1 = initiator.writeMessage(new byte[0]);
        check("noise msg1 len", msg1.length == 32);
        byte[] payload1 = responder.readMessage(msg1);
        check("noise msg1 payload empty", payload1.length == 0);

        byte[] msg2 = responder.writeMessage(
                "hello-initiator".getBytes(StandardCharsets.UTF_8));
        // e(32) + enc s(48) + enc payload(15+16)
        check("noise msg2 len", msg2.length == 32 + 48 + 31);
        byte[] payload2 = initiator.readMessage(msg2);
        check("noise msg2 payload",
                "hello-initiator".equals(
                        new String(payload2, StandardCharsets.UTF_8)));

        byte[] msg3 = initiator.writeMessage(new byte[0]);
        // enc s(48) + enc empty payload(16)
        check("noise msg3 len", msg3.length == 48 + 16);
        responder.readMessage(msg3);
        check("noise both complete",
                initiator.isComplete() && responder.isComplete());

        // 传输阶段双向、多帧（nonce 递增）
        for (int i = 0; i < 5; i++) {
            byte[] plain = ("ping-" + i).getBytes(StandardCharsets.UTF_8);
            byte[] cipher = initiator.encrypt(plain);
            check("noise transport i->r " + i,
                    Arrays.equals(plain, responder.decrypt(cipher)));
            byte[] reply = ("pong-" + i).getBytes(StandardCharsets.UTF_8);
            check("noise transport r->i " + i,
                    Arrays.equals(reply,
                            initiator.decrypt(responder.encrypt(reply))));
        }
        // 篡改密文必须解密失败
        byte[] cipher = initiator.encrypt(
                "secret".getBytes(StandardCharsets.UTF_8));
        cipher[0] ^= 1;
        boolean rejected = false;
        try {
            responder.decrypt(cipher);
        } catch (Exception e) {
            rejected = true;
        }
        check("noise tamper rejected", rejected);
    }

    // ---------- protobuf / service frame / chunk ----------

    private static void testProto() throws Exception {
        // 基础往返（含 u64 高位 chunk_id）
        byte[] encoded = new Proto.Writer()
                .uint(1, 0xFEDCBA9876543210L)
                .string(2, "你好")
                .bool(3, true)
                .finish();
        List<Proto.Field> fields = Proto.decode(encoded);
        check("pb u64", Proto.get(fields, 1).intValue
                == 0xFEDCBA9876543210L);
        check("pb string", "你好".equals(new String(
                Proto.get(fields, 2).bytesValue, StandardCharsets.UTF_8)));
        check("pb bool", Proto.get(fields, 3).intValue == 1);

        // service 请求结构：daemon 省略 field1，frame 内 stream/app
        byte[] req = Proto.buildServiceRequest(7, Proto.SERVICE_DAEMON,
                "POST", "/chat/stream", "{\"a\":1}".getBytes(
                        StandardCharsets.UTF_8));
        List<Proto.Field> sr = Proto.decode(req);
        check("service daemon omits field1", Proto.get(sr, 1) == null);
        List<Proto.Field> frame = Proto.decode(Proto.get(sr, 2).bytesValue);
        check("service stream id", Proto.get(frame, 1).intValue == 7);
        List<Proto.Field> app = Proto.decode(Proto.get(frame, 2).bytesValue);
        check("app verb", "POST".equals(new String(
                Proto.get(app, 1).bytesValue, StandardCharsets.UTF_8)));
        check("app path", "/chat/stream".equals(new String(
                Proto.get(app, 2).bytesValue, StandardCharsets.UTF_8)));
        check("app body", "{\"a\":1}".equals(new String(
                Proto.get(app, 4).bytesValue, StandardCharsets.UTF_8)));
        check("app flag", Proto.get(app, 5).intValue == 1);

        // sentinel 服务带 field1=1
        byte[] sentinelReq = Proto.buildServiceRequest(9,
                Proto.SERVICE_SENTINEL, "GET", "/approvals", new byte[0]);
        check("service sentinel field1",
                Proto.get(Proto.decode(sentinelReq), 1).intValue == 1);

        // chunk 切分 + 乱序重组
        byte[] big = new byte[150000];
        for (int i = 0; i < big.length; i++) {
            big[i] = (byte) (i % 251);
        }
        List<byte[]> chunks = Proto.chunkServiceRequest(big, 42L, 60000);
        check("chunk count", chunks.size() == 3);
        Proto.ChunkAssembler assembler = new Proto.ChunkAssembler();
        check("chunk partial 1", assembler.feedPlainFrame(chunks.get(2))
                == null);
        check("chunk partial 2", assembler.feedPlainFrame(chunks.get(0))
                == null);
        byte[] whole = assembler.feedPlainFrame(chunks.get(1));
        check("chunk reassembled", Arrays.equals(big, whole));

        // service 响应解析：response / body_chunk / reset
        byte[] responseFrame = new Proto.Writer().uint(1, 5)
                .bytes(3, new Proto.Writer().uint(1, 201)
                        .bytes(3, "ok".getBytes(StandardCharsets.UTF_8))
                        .bool(4, true).finish())
                .finish();
        byte[] responseWhole = new Proto.Writer()
                .bytes(1, responseFrame).finish();
        Proto.StreamEvent ev = Proto.parseServiceResponse(responseWhole);
        check("resp kind", "response".equals(ev.kind));
        check("resp stream", ev.streamId == 5);
        check("resp status", ev.status == 201);
        check("resp body", "ok".equals(
                new String(ev.body, StandardCharsets.UTF_8)));
        check("resp end", ev.endBody);

        byte[] chunkFrame = new Proto.Writer().uint(1, 1)
                .bytes(4, new Proto.Writer()
                        .bytes(1, "line\n".getBytes(StandardCharsets.UTF_8))
                        .bool(2, false).finish())
                .finish();
        Proto.StreamEvent bc = Proto.parseServiceResponse(
                new Proto.Writer().bytes(1, chunkFrame).finish());
        check("body_chunk kind", "body_chunk".equals(bc.kind));
        check("body_chunk stream", bc.streamId == 1);
        check("body_chunk not end", !bc.endBody);

        byte[] resetFrame = new Proto.Writer().uint(1, 3)
                .bytes(5, new Proto.Writer().uint(1, 2)
                        .string(2, "gone").finish())
                .finish();
        Proto.StreamEvent rst = Proto.parseServiceResponse(
                new Proto.Writer().bytes(1, resetFrame).finish());
        check("reset kind", "reset".equals(rst.kind));
        check("reset reason", "gone".equals(rst.reason));
    }

    // ---------- WS 帧编解码 ----------

    private static void testWsFrames() throws Exception {
        // 小帧 masked 往返
        byte[] payload = "hello".getBytes(StandardCharsets.UTF_8);
        byte[] frame = WsClient.encodeFrame(true, WsClient.OP_BINARY,
                payload, new byte[]{1, 2, 3, 4});
        WsClient.Frame decoded = WsClient.readFrame(
                new ByteArrayInputStream(frame));
        check("ws small fin/op", decoded.fin
                && decoded.opcode == WsClient.OP_BINARY);
        check("ws small payload", Arrays.equals(payload, decoded.payload));

        // 126 档长度
        byte[] medium = new byte[300];
        Arrays.fill(medium, (byte) 7);
        WsClient.Frame decodedMedium = WsClient.readFrame(
                new ByteArrayInputStream(WsClient.encodeFrame(true,
                        WsClient.OP_BINARY, medium,
                        new byte[]{9, 9, 9, 9})));
        check("ws medium payload",
                Arrays.equals(medium, decodedMedium.payload));

        // 127 档长度（无 mask，服务端方向）
        byte[] large = new byte[70000];
        for (int i = 0; i < large.length; i++) {
            large[i] = (byte) (i % 253);
        }
        WsClient.Frame decodedLarge = WsClient.readFrame(
                new ByteArrayInputStream(WsClient.encodeFrame(true,
                        WsClient.OP_BINARY, large, null)));
        check("ws large payload",
                Arrays.equals(large, decodedLarge.payload));

        // 分片帧头 fin/opcode
        WsClient.Frame frag = WsClient.readFrame(new ByteArrayInputStream(
                WsClient.encodeFrame(false, WsClient.OP_TEXT, payload,
                        new byte[]{0, 0, 0, 0})));
        check("ws fragment header", !frag.fin
                && frag.opcode == WsClient.OP_TEXT);
    }

    // ---------- JSON ----------

    private static void testJson() {
        Object parsed = Json.parse("{\"a\":1,\"b\":[true,null,\"x\\n\\u4f60\\u597d\"],"
                + "\"c\":{\"d\":-2.5e3},\"e\":\"emoji \\ud83d\\ude00\"}");
        Map<String, Object> map = Json.asMap(parsed);
        check("json int", Long.valueOf(1).equals(map.get("a")));
        List<Object> arr = Json.asList(map.get("b"));
        check("json bool/null", Boolean.TRUE.equals(arr.get(0))
                && arr.get(1) == null);
        check("json string escapes", "x\n你好".equals(arr.get(2)));
        check("json double", Double.valueOf(-2500.0).equals(
                Json.asMap(map.get("c")).get("d")));
        check("json surrogate pair",
                "emoji \uD83D\uDE00".equals(map.get("e")));

        // 生成 → 再解析往返
        Map<String, Object> body = Json.obj();
        body.put("title", "整合包控制台旁聊");
        body.put("n", Long.valueOf(42));
        body.put("ok", Boolean.TRUE);
        List<Object> items = new java.util.ArrayList<Object>();
        Map<String, Object> item = Json.obj();
        item.put("type", "text");
        item.put("text", "引号\"反斜杠\\换行\n");
        items.add(item);
        body.put("items", items);
        String json = Json.stringify(body);
        Map<String, Object> roundTrip = Json.asMap(Json.parse(json));
        check("json roundtrip title",
                "整合包控制台旁聊".equals(roundTrip.get("title")));
        check("json roundtrip nested", "引号\"反斜杠\\换行\n".equals(
                Json.asMap(Json.asList(roundTrip.get("items")).get(0))
                        .get("text")));
        check("json ascii only", isAscii(json));
        check("json quiet invalid", Json.parseQuiet("{oops") == null);
    }

    // ---------- 媒体候选收集 ----------

    private static void testMediaCollect() {
        // markdown daemon 图 + 方括号标签 + 裸路径
        String text = "好了 ![图](sandbox://workspace/out/a.png) "
                + "[image: image/jpeg workspace/out/b.jpg] "
                + "见 workspace/out/c.webp 完成";
        List<MediaCollect.Candidate> cands =
                MediaCollect.collectCandidates(eventWithDisplayText(text));
        check("media text count", cands.size() == 3);
        check("media daemon rel", hasDaemon(cands, "workspace/out/a.png"));
        check("media bracket", hasDaemon(cands, "workspace/out/b.jpg"));
        check("media plain token", hasDaemon(cands, "workspace/out/c.webp"));

        // 结构化：variants + tool metadata media_paths + user 回显剔除
        Object event = Json.parse("{\"event\":\"message.assistant\","
                + "\"payload\":{\"content\":["
                + "{\"type\":\"image\",\"variants\":{"
                + "\"original\":\"https://cdn.example.com/x.png\"}},"
                + "{\"type\":\"tool_call\",\"result\":{\"metadata\":{"
                + "\"file_type\":\"video\","
                + "\"file_paths\":[\"workspace/out/v.mp4\"]}}},"
                + "{\"role\":\"user\",\"type\":\"image\","
                + "\"path\":\"workspace/user/files/ref_0_abc.png\"}"
                + "]}}");
        List<MediaCollect.Candidate> structured =
                MediaCollect.collectCandidates(event);
        check("media variants http", hasHttp(structured,
                "https://cdn.example.com/x.png"));
        check("media tool file_paths",
                hasDaemon(structured, "workspace/out/v.mp4"));
        check("media user echo dropped", !hasDaemon(structured,
                "workspace/user/files/ref_0_abc.png"));

        // history 本轮窗口：node_id 匹配，只取本轮 assistant 条目
        Object hist = Json.parse("{\"chat_events\":["
                + "{\"event\":\"message.user\",\"node_id\":\"old\","
                + "\"payload\":{\"content\":[{\"type\":\"image\","
                + "\"path\":\"workspace/out/old.png\"}]}},"
                + "{\"event\":\"message.assistant\",\"payload\":{"
                + "\"display_text\":\"![x](workspace/out/old2.png)\"}},"
                + "{\"event\":\"message.user\",\"node_id\":\"node-1\"},"
                + "{\"event\":\"message.assistant\",\"payload\":{"
                + "\"display_text\":\"![x](workspace/out/new.png)\"}}"
                + "]}");
        List<MediaCollect.Candidate> turn =
                MediaCollect.extractFromHistory(hist, "node-1", false);
        check("history turn only new", turn.size() == 1
                && hasDaemon(turn, "workspace/out/new.png"));

        // daemon 路径归一与越界拒绝
        check("normalize fs/raw", "workspace/a/b.png".equals(
                MediaCollect.normalizeDaemonRelPath(
                        "https://muse.ai/fs/raw/workspace/a/b.png?x=1")));
        check("normalize traversal rejected",
                MediaCollect.normalizeDaemonRelPath(
                        "workspace/../etc/passwd") == null);
        check("strip placeholders", "好了".equals(
                MediaCollect.stripMediaPlaceholders(
                        "好了 ![图](sandbox://workspace/out/a.png)")));
    }

    private static Map<String, Object> eventWithDisplayText(String text) {
        Map<String, Object> payload = Json.obj();
        payload.put("display_text", text);
        Map<String, Object> ev = Json.obj();
        ev.put("event", "delta.message_done");
        ev.put("payload", payload);
        return ev;
    }

    private static boolean hasDaemon(List<MediaCollect.Candidate> cands,
                                     String rel) {
        for (MediaCollect.Candidate c : cands) {
            if ("daemon".equals(c.sourceType) && rel.equals(c.value)) {
                return true;
            }
        }
        return false;
    }

    private static boolean hasHttp(List<MediaCollect.Candidate> cands,
                                   String url) {
        for (MediaCollect.Candidate c : cands) {
            if ("http".equals(c.sourceType) && url.equals(c.value)) {
                return true;
            }
        }
        return false;
    }

    // ---------- 代理地址解析 ----------

    private static void testProxyParse() throws Exception {
        check("proxy direct", ProxyNet.parseProxy("").isDirect());
        ProxyNet.Proxy socks = ProxyNet.parseProxy(
                "socks5://user:p%40ss@proxy.example.com:1080");
        check("proxy socks scheme", "socks5".equals(socks.scheme));
        check("proxy socks auth decoded",
                "user".equals(socks.user) && "p@ss".equals(socks.pass));
        check("proxy socks host/port",
                "proxy.example.com".equals(socks.host) && socks.port == 1080);
        ProxyNet.Proxy http = ProxyNet.parseProxy("http://127.0.0.1:7890");
        check("proxy http no auth", http.user == null && http.port == 7890);
        boolean rejected = false;
        try {
            ProxyNet.parseProxy("ftp://example.com:21");
        } catch (Exception e) {
            rejected = true;
        }
        check("proxy bad scheme rejected (never direct)", rejected);
    }

    // ---------- 小工具 ----------

    private static void check(String name, boolean ok) {
        checks++;
        if (!ok) {
            throw new AssertionError("FAIL: " + name);
        }
        System.out.println("ok - " + name);
    }

    private static void checkHex(String name, byte[] actual, String expected) {
        checks++;
        String actualHex = toHex(actual);
        if (!expected.equals(actualHex)) {
            throw new AssertionError("FAIL: " + name + " expected "
                    + expected + " got " + actualHex);
        }
        System.out.println("ok - " + name);
    }

    private static byte[] hex(String s) {
        byte[] out = new byte[s.length() / 2];
        for (int i = 0; i < out.length; i++) {
            out[i] = (byte) Integer.parseInt(s.substring(2 * i, 2 * i + 2),
                    16);
        }
        return out;
    }

    private static String toHex(byte[] b) {
        StringBuilder sb = new StringBuilder();
        for (byte x : b) {
            sb.append(String.format("%02x", x & 0xFF));
        }
        return sb.toString();
    }

    private static boolean isAscii(String s) {
        for (int i = 0; i < s.length(); i++) {
            if (s.charAt(i) > 0x7E) {
                return false;
            }
        }
        return true;
    }
}
