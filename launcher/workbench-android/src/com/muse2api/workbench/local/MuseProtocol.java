package com.muse2api.workbench.local;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/**
 * 工作台 APK 本地版协议内核：Muse 原生协议的纯 Java 实现（零第三方依赖，
 * Android API 26+ 与桌面 JVM 都能编译运行，不 import android.*）。
 *
 * 事实来源为同仓库 Python 实现 shell/api/muse_protocol.py +
 * protocol_kernel.py，逐项对照自研：
 *   auth/check → vm/wake + lease-vm → hatch/token → noise-notary-token
 *   → WSS Noise_XX_25519_AESGCM_SHA256 握手 → protobuf chunk/service frame
 *   → /session/start 建旁聊（或复用传入 sessionId）→ /chat/subscribe
 *   → /chat/stream 发 prompt + 参考图附件 → 收集 delta 文本与媒体候选
 *   → 媒体字节拉回（daemon 路径 /fs/raw、/fs/read；http 直链直拉）。
 *
 * 每次 chat() 建一条新连接、用完即关（不做 Python 版的长连接复用/断线
 * 重连）；sessionId 由调用方保存并在下次传入即可续聊同一旁聊。
 * proxyUrl 为 "" 直连，或 socks5://、socks5h://、http://（可带账密）；
 * HTTPS 与 WSS 都走代理，代理失败直接抛，绝不静默直连。
 * 登录过期抛出的异常信息含「登录已过期」。
 *
 * 线程：chat()/authCheck() 均为同步阻塞调用，调用方应在后台线程执行；
 * Listener.onText 在 chat() 所在线程回调。
 */
public final class MuseProtocol {
    private MuseProtocol() {
    }

    public interface Listener {
        void onText(String delta);
    }

    public static final class Media {
        public String mime;
        public byte[] data;
        /** 来源引用：http 直链，或 daemon 工作区相对路径；data 内联时为备选直链（可空）。 */
        public String url;
    }

    public static final class Result {
        public String text;
        public List<Media> media;
        public String sessionId;
    }

    private static final String MUSE_ORIGIN = "https://muse.ai";
    private static final String DEFAULT_NOISE_WS = "wss://hatch.metaaivm.com/v1/noise";
    private static final String SESSION_TITLE = "整合包控制台旁聊";
    private static final long INLINE_IMAGE_SINGLE_MAX = 2L * 1024 * 1024;
    private static final long INLINE_IMAGE_TOTAL_MAX = 3L * 1024 * 1024;
    private static final int FS_WRITE_CHUNK = 262144;
    private static final long FS_SINGLE_WRITE_MAX = 8L * 1024 * 1024;

    // ---------- 公开接口 ----------

    /**
     * 校验登录态：POST /api/auth/check，ok=true 返回 true。
     * 401/403 抛含「登录已过期」的异常；cookie 为空同样抛。
     */
    public static boolean authCheck(String cookieHeader, String proxyUrl)
            throws Exception {
        if (cookieHeader == null || cookieHeader.trim().isEmpty()) {
            throw new Exception("缺少 Muse 登录 Cookie（登录已过期或未登录）");
        }
        ProxyNet.Proxy proxy = ProxyNet.parseProxy(proxyUrl);
        HttpJson resp = postJson(MUSE_ORIGIN + "/api/auth/check",
                cookieHeader, Json.obj(), proxy, 15000);
        if (resp.status == 401 || resp.status == 403) {
            throw new Exception("Muse 登录已过期或被风控拦截");
        }
        Map<String, Object> body = Json.asMap(resp.value);
        return body != null && Boolean.TRUE.equals(body.get("ok"));
    }

    /**
     * 发一轮对话（可带参考图），流式回调文本增量，返回全文 + 媒体 + sessionId。
     *
     * @param sessionId 为空则新建旁聊；非空则订阅已有旁聊续聊
     * @param refImages 参考图字节列表（可为 null）；refMimes 与之平行（可为
     *                  null 或含 null，缺省按魔数识别）
     * @param listener  文本增量回调（可为 null）
     * @param timeoutMs 整轮预算（建连+生成）；&lt;=0 时默认 300 秒。
     *                  超时但已收到文本/媒体时返回已收到的部分，不抛。
     */
    public static Result chat(String cookieHeader, String proxyUrl,
                              String sessionId, String prompt,
                              List<byte[]> refImages, List<String> refMimes,
                              Listener listener, long timeoutMs)
            throws Exception {
        if (cookieHeader == null || cookieHeader.trim().isEmpty()) {
            throw new Exception("缺少 Muse 登录 Cookie（登录已过期或未登录）");
        }
        String text = prompt == null ? "" : prompt;
        long budget = timeoutMs > 0 ? timeoutMs : 300000L;
        long deadline = System.currentTimeMillis() + budget;
        ProxyNet.Proxy proxy = ProxyNet.parseProxy(proxyUrl);
        if (!authCheck(cookieHeader, proxyUrl)) {
            throw new Exception("Muse 登录已过期（auth/check 未通过）");
        }
        GatewayCreds creds = fetchGatewayCreds(cookieHeader, proxy, deadline);
        Conn conn = connect(creds, proxy, deadline);
        try {
            String sid = conn.ensureSession(
                    sessionId == null ? "" : sessionId.trim());
            TurnOutcome outcome = runTurn(conn, sid, text, refImages,
                    refMimes, listener, deadline);
            Result result = new Result();
            result.text = outcome.text;
            result.sessionId = sid;
            result.media = resolveMedia(conn, outcome.candidates,
                    cookieHeader, proxy);
            return result;
        } finally {
            conn.close();
        }
    }

    // ---------- 网关凭据（HTTP，cookie 鉴权） ----------

    private static final class HttpJson {
        int status;
        Object value;
    }

    private static Map<String, String> museHeaders(String cookieHeader) {
        Map<String, String> h = new LinkedHashMap<String, String>();
        h.put("Cookie", cookieHeader);
        h.put("Origin", MUSE_ORIGIN);
        h.put("Referer", MUSE_ORIGIN + "/");
        h.put("Accept", "application/json");
        h.put("Content-Type", "application/json");
        h.put("sec-ch-ua",
                "\"Chromium\";v=\"136\", \"Google Chrome\";v=\"136\", \"Not.A/Brand\";v=\"99\"");
        h.put("sec-ch-ua-mobile", "?0");
        h.put("sec-ch-ua-platform", "\"macOS\"");
        h.put("sec-fetch-site", "same-origin");
        h.put("sec-fetch-mode", "cors");
        h.put("sec-fetch-dest", "empty");
        h.put("User-Agent", "Mozilla/5.0");
        return h;
    }

    private static HttpJson postJson(String url, String cookieHeader,
                                     Map<String, Object> body,
                                     ProxyNet.Proxy proxy, int timeoutMs)
            throws Exception {
        byte[] payload = Json.stringify(body).getBytes(StandardCharsets.UTF_8);
        ProxyNet.HttpResponse resp = ProxyNet.httpRequest("POST", url,
                museHeaders(cookieHeader), payload, proxy, timeoutMs,
                4 * 1024 * 1024, false);
        HttpJson out = new HttpJson();
        out.status = resp.status;
        String raw = new String(resp.body, StandardCharsets.UTF_8);
        out.value = raw.trim().isEmpty() ? Json.obj() : Json.parseQuiet(raw);
        if (out.value == null) {
            out.value = raw;
        }
        return out;
    }

    private static final class GatewayCreds {
        String vmId;
        String gatewayUrl;
        String authToken;
        String notaryToken;

        String wsUrl() {
            String base = resolveNoiseWsUrl(gatewayUrl);
            StringBuilder q = new StringBuilder();
            q.append("vm_id=").append(ProxyNet.percentEncode(vmId, false));
            q.append("&auth_token=")
                    .append(ProxyNet.percentEncode(authToken, false));
            q.append("&app_id=hatch-web");
            q.append("&request_id=").append(UUID.randomUUID().toString());
            if (notaryToken != null && !notaryToken.isEmpty()) {
                q.append("&notary_token=")
                        .append(ProxyNet.percentEncode(notaryToken, false));
            }
            return base + "?" + q.toString();
        }
    }

    /** gatewayUrl 归一为 wss://&lt;host&gt;/v1/noise；非官方域回退默认网关。 */
    private static String resolveNoiseWsUrl(String gatewayUrl) {
        String t = gatewayUrl == null ? "" : gatewayUrl.trim();
        String normalized;
        if (t.startsWith("wss://") || t.startsWith("ws://")) {
            normalized = t;
        } else if (t.startsWith("https://")) {
            normalized = "wss://" + t.substring("https://".length());
        } else if (t.startsWith("http://")) {
            normalized = "ws://" + t.substring("http://".length());
        } else if (t.contains(".")) {
            normalized = "wss://" + t;
        } else {
            return DEFAULT_NOISE_WS;
        }
        try {
            java.net.URI uri = new java.net.URI(normalized);
            String host = uri.getHost() == null ? ""
                    : uri.getHost().toLowerCase();
            if (host.equals("hatch.metaaivm.com")
                    || host.endsWith(".metaaivm.com")
                    || host.endsWith(".muse.ai")
                    || host.endsWith(".meta.ai")) {
                StringBuilder sb = new StringBuilder();
                sb.append(uri.getScheme()).append("://").append(host);
                if (uri.getPort() >= 0) {
                    sb.append(':').append(uri.getPort());
                }
                sb.append("/v1/noise");
                return sb.toString();
            }
        } catch (Exception ignored) {
        }
        return DEFAULT_NOISE_WS;
    }

    /**
     * wake + lease-vm 轮询 → hatch/token → noise-notary-token（可缺省）。
     * 每 3 轮 wake 一次，vmType 依次试 standard / hatch_vm，
     * status=assigned 且 gatewayUrl/vmId 非空才算租到；
     * notary 以 delegation. 开头表示机密 VM，直接报错。
     */
    private static GatewayCreds fetchGatewayCreds(String cookieHeader,
                                                  ProxyNet.Proxy proxy,
                                                  long deadline)
            throws Exception {
        String[] leased = null; // vmId, vmName, gatewayUrl
        int rounds = 14;
        for (int rnd = 0; rnd < rounds && leased == null; rnd++) {
            if (rnd % 3 == 0) {
                try {
                    Map<String, Object> wakeBody = Json.obj();
                    wakeBody.put("retry_count", Long.valueOf(rnd));
                    postJson(MUSE_ORIGIN + "/api/hatch/vm/wake", cookieHeader,
                            wakeBody, proxy, 4000);
                } catch (Exception ignored) {
                    // wake 失败不致命，继续 lease
                }
            }
            for (String vmType : new String[]{"standard", "hatch_vm"}) {
                Map<String, Object> leaseBody = Json.obj();
                leaseBody.put("vmType", vmType);
                HttpJson resp = postJson(MUSE_ORIGIN + "/api/hatch/lease-vm",
                        cookieHeader, leaseBody, proxy, 15000);
                if (resp.status == 401 || resp.status == 403) {
                    throw new Exception("Muse 登录已过期");
                }
                Map<String, Object> v = Json.asMap(resp.value);
                if (resp.status < 200 || resp.status >= 300 || v == null) {
                    continue;
                }
                String gw = Json.str(v, "gatewayUrl");
                String vmName = Json.str(v, "vmName");
                String vmId = Json.str(v, "vmId");
                if (vmId == null) {
                    vmId = vmName;
                }
                String status = Json.str(v, "status");
                if ("assigned".equals(status) && gw != null && vmId != null) {
                    leased = new String[]{vmId,
                            vmName != null ? vmName : vmId, gw};
                    break;
                }
                String low = status == null ? "" : status.toLowerCase();
                if (low.equals("error") || low.equals("failed")
                        || low.equals("disconnected") || low.equals("suspended")
                        || low.equals("banned") || low.equals("denied")
                        || low.equals("disabled")) {
                    throw new Exception("Muse VM 状态异常 (" + status + ")");
                }
            }
            if (leased == null && rnd < rounds - 1) {
                if (System.currentTimeMillis() > deadline) {
                    break;
                }
                Thread.sleep(1800);
            }
        }
        if (leased == null) {
            throw new Exception("Muse VM 暂未分配（lease 超时，请稍后重试）");
        }
        Map<String, Object> tokenBody = Json.obj();
        tokenBody.put("vmAddress", leased[2]);
        tokenBody.put("vmName", leased[1]);
        HttpJson tokResp = postJson(MUSE_ORIGIN + "/api/hatch/token",
                cookieHeader, tokenBody, proxy, 30000);
        if (tokResp.status == 401 || tokResp.status == 403) {
            throw new Exception("Muse 登录已过期或触发风控");
        }
        Map<String, Object> tok = Json.asMap(tokResp.value);
        String token = tok == null ? null : Json.str(tok, "token");
        if (tokResp.status < 200 || tokResp.status >= 300 || token == null) {
            throw new Exception("Muse 获取 token 失败: HTTP " + tokResp.status);
        }
        String notary = Json.str(tok, "notary_token");
        if (notary == null) {
            try {
                Map<String, Object> notaryBody = Json.obj();
                notaryBody.put("vmName", leased[1]);
                HttpJson nv = postJson(
                        MUSE_ORIGIN + "/api/hatch/noise-notary-token",
                        cookieHeader, notaryBody, proxy, 15000);
                Map<String, Object> nvMap = Json.asMap(nv.value);
                if (nvMap != null) {
                    notary = Json.str(nvMap, "notaryToken");
                    if (notary == null) {
                        notary = Json.str(nvMap, "notary_token");
                    }
                }
            } catch (Exception ignored) {
                notary = null;
            }
        }
        if (notary != null && notary.startsWith("delegation.")) {
            throw new Exception("机密 VM (CVM) 需网页端证明，本地协议暂不支持");
        }
        GatewayCreds creds = new GatewayCreds();
        creds.vmId = leased[0];
        creds.gatewayUrl = leased[2];
        creds.authToken = token;
        creds.notaryToken = notary;
        return creds;
    }

    // ---------- 连接：WSS + Noise 握手 + 帧分发 ----------

    private static Conn connect(GatewayCreds creds, ProxyNet.Proxy proxy,
                                long deadline) throws Exception {
        WsClient ws = null;
        Exception last = null;
        for (int attempt = 0; attempt < 3 && ws == null; attempt++) {
            String url = creds.wsUrl();
            if (attempt > 0) { // 重试走默认网关（保留查询参数）
                int q = url.indexOf('?');
                url = DEFAULT_NOISE_WS + (q >= 0 ? url.substring(q) : "");
            }
            try {
                ws = WsClient.connect(url, proxy, 20000);
            } catch (Exception e) {
                last = e;
                if (attempt < 2) {
                    Thread.sleep(1000);
                }
            }
        }
        if (ws == null) {
            throw new Exception("协议 WS 连接失败: "
                    + (last == null ? "未知" : last.getMessage()));
        }
        try {
            ws.setReadTimeout(30000);
            Noise.Handshake noise = new Noise.Handshake(true, null);
            ws.sendBinary(noise.writeMessage(new byte[0]));
            byte[] msg2 = null;
            while (msg2 == null) {
                WsClient.Message msg = ws.readMessage();
                if (msg.opcode == WsClient.OP_BINARY) {
                    msg2 = msg.data;
                }
            }
            byte[] payload2 = noise.readMessage(msg2);
            if (new String(payload2, StandardCharsets.UTF_8)
                    .contains("confidential")) {
                throw new Exception("Muse CVM 机密实例需走网页端，本地协议暂不支持");
            }
            ws.sendBinary(noise.writeMessage(new byte[0]));
            Conn conn = new Conn(ws, noise);
            conn.start();
            return conn;
        } catch (Exception e) {
            ws.close();
            throw e;
        }
    }

    private static final class UnaryResponse {
        int status;
        byte[] body;
    }

    private static final class Conn {
        private final WsClient ws;
        private final Noise.Handshake noise;
        private final Proto.ChunkAssembler assembler =
                new Proto.ChunkAssembler();
        private final BlockingQueue<Proto.StreamEvent> events =
                new LinkedBlockingQueue<Proto.StreamEvent>();
        private final Map<Long, BlockingQueue<Proto.StreamEvent>> responses =
                new ConcurrentHashMap<Long, BlockingQueue<Proto.StreamEvent>>();
        private final Object sendLock = new Object();
        private long nextStream = 2;
        volatile boolean dead;
        volatile String deadReason = "";
        private volatile boolean closed;

        Conn(WsClient ws, Noise.Handshake noise) {
            this.ws = ws;
            this.noise = noise;
        }

        void start() {
            Thread reader = new Thread(new Runnable() {
                @Override
                public void run() {
                    readerLoop();
                }
            }, "muse-protocol-reader");
            reader.setDaemon(true);
            reader.start();
            Thread pinger = new Thread(new Runnable() {
                @Override
                public void run() {
                    while (!closed && !dead) {
                        try {
                            Thread.sleep(20000);
                        } catch (InterruptedException e) {
                            return;
                        }
                        if (closed || dead) {
                            return;
                        }
                        try {
                            ws.sendPing();
                        } catch (Exception e) {
                            return; // reader 线程会感知断线
                        }
                    }
                }
            }, "muse-protocol-ping");
            pinger.setDaemon(true);
            pinger.start();
        }

        private void readerLoop() {
            try {
                ws.setReadTimeout(0); // 长等待靠 ping 保活，读不设超时
                while (!closed) {
                    WsClient.Message msg = ws.readMessage();
                    if (msg.opcode != WsClient.OP_BINARY) {
                        continue;
                    }
                    byte[] whole = assembler.feedPlainFrame(
                            noise.decrypt(msg.data));
                    if (whole == null) {
                        continue;
                    }
                    Proto.StreamEvent ev = Proto.parseServiceResponse(whole);
                    if (ev == null) {
                        continue;
                    }
                    if (ev.streamId == 1) {
                        events.put(ev);
                    } else {
                        BlockingQueue<Proto.StreamEvent> q =
                                responses.get(ev.streamId);
                        if (q != null) {
                            q.put(ev);
                        }
                    }
                }
            } catch (Exception e) {
                if (!closed) {
                    deadReason = e.getMessage() == null
                            ? e.getClass().getSimpleName() : e.getMessage();
                }
            } finally {
                dead = true;
                Proto.StreamEvent poison = new Proto.StreamEvent();
                poison.kind = "__dead__";
                poison.streamId = 1;
                events.offer(poison);
            }
        }

        long allocStream() {
            synchronized (sendLock) {
                return nextStream++;
            }
        }

        void sendReq(long streamId, String verb, String path, byte[] body)
                throws Exception {
            byte[] req = Proto.buildServiceRequest(streamId,
                    Proto.SERVICE_DAEMON, verb, path, body);
            // 加密与发送必须原子：Noise nonce 顺序即帧顺序
            synchronized (sendLock) {
                for (byte[] chunk : Proto.chunkServiceRequest(req)) {
                    ws.sendBinary(noise.encrypt(chunk));
                }
            }
        }

        UnaryResponse unary(String verb, String path, byte[] body,
                            long timeoutMs) throws Exception {
            long sid = allocStream();
            BlockingQueue<Proto.StreamEvent> queue =
                    new LinkedBlockingQueue<Proto.StreamEvent>();
            responses.put(sid, queue);
            try {
                sendReq(sid, verb, path, body);
                long end = System.currentTimeMillis() + timeoutMs;
                ByteArrayOutputStream chunks = new ByteArrayOutputStream();
                int status = 200;
                while (System.currentTimeMillis() < end) {
                    Proto.StreamEvent ev = queue.poll(100,
                            TimeUnit.MILLISECONDS);
                    if (ev == null) {
                        if (dead) {
                            throw new Exception("协议连接已断开: " + deadReason);
                        }
                        continue;
                    }
                    if ("reset".equals(ev.kind)) {
                        String reason = ev.reason == null ? "" : ev.reason;
                        if (reason.length() > 120) {
                            reason = reason.substring(0, 120);
                        }
                        throw new Exception("reset " + ev.code + " " + reason);
                    }
                    if ("response".equals(ev.kind)) {
                        status = ev.status;
                    }
                    chunks.write(ev.body, 0, ev.body.length);
                    if (ev.endBody) {
                        UnaryResponse out = new UnaryResponse();
                        out.status = status;
                        out.body = chunks.toByteArray();
                        return out;
                    }
                }
                throw new Exception("unary " + path + " timeout");
            } finally {
                responses.remove(sid);
            }
        }

        /** 建新旁聊或订阅已有旁聊；订阅后等 1.2 秒并清掉重放事件防串话。 */
        String ensureSession(String existingSessionId) throws Exception {
            if (existingSessionId != null && !existingSessionId.isEmpty()) {
                subscribe(existingSessionId);
                return existingSessionId;
            }
            Map<String, Object> params = Json.obj();
            params.put("origin", "fresh");
            params.put("lifecycle", "persistent");
            Map<String, Object> body = Json.obj();
            body.put("method", "/api/session/start");
            body.put("params", params);
            UnaryResponse resp = unary("POST", "/session/start",
                    Json.stringify(body).getBytes(StandardCharsets.UTF_8),
                    20000);
            Object val = Json.parseQuiet(
                    new String(resp.body, StandardCharsets.UTF_8));
            String sid = findSessionId(val, 0);
            if (sid == null) {
                throw new Exception("session/start 未返回 session_id");
            }
            try {
                Map<String, Object> rename = Json.obj();
                rename.put("session_id", sid);
                rename.put("title", SESSION_TITLE);
                unary("POST", "/session/rename",
                        Json.stringify(rename)
                                .getBytes(StandardCharsets.UTF_8), 8000);
            } catch (Exception ignored) {
                // 改名失败不影响对话
            }
            subscribe(sid);
            return sid;
        }

        private void subscribe(String sessionId) throws Exception {
            Map<String, Object> body = Json.obj();
            body.put("delta_stream", Boolean.TRUE);
            body.put("session_id", sessionId);
            sendReq(1, "POST", "/chat/subscribe",
                    Json.stringify(body).getBytes(StandardCharsets.UTF_8));
            Thread.sleep(1200);
            drainEvents();
            if (dead) {
                throw new Exception("协议连接已断开: " + deadReason);
            }
        }

        void drainEvents() {
            Proto.StreamEvent ev;
            while ((ev = events.poll()) != null) {
                if ("__dead__".equals(ev.kind)) {
                    events.offer(ev); // 死亡信号留给等待方
                    break;
                }
            }
        }

        void close() {
            closed = true;
            ws.close();
        }
    }

    private static String findSessionId(Object val, int depth) {
        if (depth > 5) {
            return null;
        }
        Map<String, Object> map = Json.asMap(val);
        if (map != null) {
            String sid = Json.str(map, "session_id");
            if (sid == null) {
                sid = Json.str(map, "sessionId");
            }
            if (sid != null) {
                return sid;
            }
            for (Object v : map.values()) {
                String found = findSessionId(v, depth + 1);
                if (found != null) {
                    return found;
                }
            }
        }
        List<Object> list = Json.asList(val);
        if (list != null) {
            for (Object v : list) {
                String found = findSessionId(v, depth + 1);
                if (found != null) {
                    return found;
                }
            }
        }
        return null;
    }

    // ---------- 一轮对话：发 prompt、收集 delta 与媒体候选 ----------

    private static final class TurnOutcome {
        String text = "";
        List<MediaCollect.Candidate> candidates =
                new ArrayList<MediaCollect.Candidate>();
    }

    private static final class ChatEvent {
        String name = "";
        Map<String, Object> payload;
        Map<String, Object> raw;
        String textDelta = "";
        boolean done;
    }

    /** 解析 subscribe 流的一行 JSON（可带 data: 前缀），对照 Python parse_event_line。 */
    private static ChatEvent parseEventLine(String line) {
        String s = line == null ? "" : line.trim();
        if (s.startsWith("data:")) {
            s = s.substring(5).trim();
        }
        if (s.isEmpty()) {
            return null;
        }
        Map<String, Object> ev = Json.asMap(Json.parseQuiet(s));
        if (ev == null) {
            return null;
        }
        ChatEvent out = new ChatEvent();
        out.raw = ev;
        String name = Json.str(ev, "event");
        if (name == null) {
            name = Json.str(ev, "event_name");
        }
        out.name = name == null ? "" : name;
        Map<String, Object> payload = Json.asMap(ev.get("payload"));
        out.payload = payload != null ? payload : ev;
        if (out.name.equals("delta.text_append")) {
            String t = Json.str(out.payload, "text");
            if (t == null) {
                t = Json.str(out.payload, "delta");
            }
            if (t == null && ev.get("text") instanceof String) {
                t = (String) ev.get("text");
            }
            out.textDelta = t == null ? "" : t;
        } else if (out.name.equals("delta.message_done")
                || out.name.equals("message.assistant")
                || out.name.equals("delta.presentation")) {
            String t = null;
            if (out.payload.get("display_text") instanceof String) {
                t = (String) out.payload.get("display_text");
            } else if (out.payload.get("content") instanceof String) {
                t = (String) out.payload.get("content");
            } else if (ev.get("display_text") instanceof String) {
                t = (String) ev.get("display_text");
            }
            out.textDelta = t == null ? "" : t;
        }
        out.done = out.name.equals("delta.message_done")
                || out.name.equals("message.assistant");
        return out;
    }

    /** stream body 字节 → JSON 行（处理粘包/半包与 data: 前缀）。 */
    private static final class LineBuffer {
        private final ByteArrayOutputStream buf = new ByteArrayOutputStream();

        List<String> feed(byte[] data, boolean endBody) {
            buf.write(data, 0, data.length);
            List<String> lines = new ArrayList<String>();
            byte[] all = buf.toByteArray();
            int start = 0;
            for (int i = 0; i < all.length; i++) {
                if (all[i] == '\n') {
                    String s = new String(all, start, i - start,
                            StandardCharsets.UTF_8).trim();
                    if (!s.isEmpty()) {
                        lines.add(s);
                    }
                    start = i + 1;
                }
            }
            buf.reset();
            if (start < all.length) {
                buf.write(all, start, all.length - start);
            }
            if (buf.size() > 0) {
                String s = new String(buf.toByteArray(),
                        StandardCharsets.UTF_8).trim();
                if (endBody) {
                    if (!s.isEmpty()) {
                        lines.add(s);
                    }
                    buf.reset();
                } else if (s.endsWith("}")) {
                    String jsonText = s.startsWith("data:")
                            ? s.substring(5).trim() : s;
                    if (Json.parseQuiet(jsonText) != null) {
                        lines.add(s);
                        buf.reset();
                    }
                }
            }
            return lines;
        }
    }

    private static TurnOutcome runTurn(Conn conn, String sessionId,
                                       String prompt,
                                       List<byte[]> refImages,
                                       List<String> refMimes,
                                       Listener listener, long deadline)
            throws Exception {
        conn.drainEvents(); // 清掉上一轮残留事件，防串话
        AttachmentResult attachments = buildAttachments(conn, refImages,
                refMimes);
        String fullPrompt = appendUploadedManifest(prompt, attachments.items);
        String nodeId = UUID.randomUUID().toString();
        long stream = conn.allocStream();
        List<Object> items = new ArrayList<Object>(attachments.items);
        if (!fullPrompt.trim().isEmpty() || items.isEmpty()) {
            Map<String, Object> textItem = Json.obj();
            textItem.put("type", "text");
            textItem.put("text", fullPrompt);
            items.add(textItem);
        }
        Map<String, Object> body = Json.obj();
        body.put("items", items);
        body.put("node_id", nodeId);
        List<Object> caps = new ArrayList<Object>();
        caps.add("delta_stream");
        body.put("capabilities", caps);
        body.put("session_id", sessionId);
        conn.sendReq(stream, "POST", "/chat/stream",
                Json.stringify(body).getBytes(StandardCharsets.UTF_8));

        MediaCollect.Bag bag = new MediaCollect.Bag();
        LineBuffer lineBuffer = new LineBuffer();
        StringBuilder text = new StringBuilder();
        long t0 = System.currentTimeMillis();
        long lastEvent = t0;
        long doneAt = 0;
        long pendingAt = 0;
        long approvalAt = 0;
        long lastHistPoll = 0;

        while (System.currentTimeMillis() < deadline) {
            Proto.StreamEvent ev = conn.events.poll(500,
                    TimeUnit.MILLISECONDS);
            long now = System.currentTimeMillis();
            if (ev != null && "__dead__".equals(ev.kind)) {
                throw new Exception("协议连接已断开: " + conn.deadReason);
            }
            if (ev != null && !"reset".equals(ev.kind)) {
                for (String line : lineBuffer.feed(ev.body, ev.endBody)) {
                    ChatEvent ce = parseEventLine(line);
                    if (ce == null) {
                        continue;
                    }
                    lastEvent = now;
                    if (!ce.name.startsWith("message.user")) {
                        for (MediaCollect.Candidate cand
                                : MediaCollect.collectCandidates(ce.raw)) {
                            bag.add(cand);
                        }
                    }
                    if (ce.name.equals("delta.text_append")
                            && !ce.textDelta.isEmpty()) {
                        text.append(ce.textDelta);
                        notifyListener(listener, ce.textDelta);
                    } else if (ce.done && !ce.textDelta.isEmpty()) {
                        String current = text.toString();
                        if (current.isEmpty()) {
                            text.append(ce.textDelta);
                            notifyListener(listener, ce.textDelta);
                        } else if (ce.textDelta.startsWith(current)
                                && ce.textDelta.length() > current.length()) {
                            String suffix =
                                    ce.textDelta.substring(current.length());
                            text.append(suffix);
                            notifyListener(listener, suffix);
                        } else if (!ce.textDelta.equals(current)) {
                            // 完成文本为准（delta 可能只是节选/重排）
                            text.setLength(0);
                            text.append(ce.textDelta);
                        }
                    }
                    if (ce.name.startsWith("approval.")
                            || ce.name.startsWith("permission.")) {
                        if (approvalAt == 0) {
                            approvalAt = now;
                        }
                    }
                    if (ce.done) {
                        if (MediaCollect.messageDoneHasPendingWork(
                                ce.payload)) {
                            if (pendingAt == 0) {
                                pendingAt = now;
                            }
                        } else if (doneAt == 0) {
                            doneAt = now;
                        }
                    }
                }
            }
            now = System.currentTimeMillis();
            List<MediaCollect.Candidate> expected = expectedCandidates(
                    bag, attachments);
            long quiet = now - lastEvent;
            if (!expected.isEmpty() && doneAt > 0) {
                break;
            }
            if (!expected.isEmpty() && quiet > 10000) {
                break;
            }
            if (approvalAt > 0 && expected.isEmpty()
                    && now - approvalAt > 30000 && quiet > 30000) {
                throw new Exception("生成触发审批请求，本地协议暂未接审批，"
                        + "请在 Muse 里处理后重试");
            }
            if (doneAt > 0 && expected.isEmpty()) {
                // message_done 后 settle 等媒体：承诺异步交付则久等并轮询
                // history，普通文本回复短 settle 后即返回，不拖住对话。
                boolean promises = MediaCollect.textPromisesAsyncMedia(
                        text.toString());
                long settleMs = promises ? 180000 : 2500;
                if (now - doneAt > settleMs) {
                    break;
                }
            }
            if (pendingAt > 0 && doneAt == 0 && expected.isEmpty()
                    && now - pendingAt > 180000 && quiet > 60000) {
                break;
            }
            if (expected.isEmpty()
                    && (doneAt > 0 || pendingAt > 0 || quiet > 45000
                    || now - t0 > 30000)
                    && now - lastHistPoll > 20000) {
                lastHistPoll = now;
                pollHistoryMedia(conn, sessionId, nodeId, bag, false);
                if (!expectedCandidates(bag, attachments).isEmpty()
                        && doneAt > 0) {
                    break;
                }
            }
        }

        boolean timedOut = System.currentTimeMillis() >= deadline;
        if (!timedOut) {
            // settle：收尾事件（媒体常在 done 后几百毫秒才到）
            long settleEnd = System.currentTimeMillis() + 1200;
            while (System.currentTimeMillis() < settleEnd) {
                Proto.StreamEvent ev = conn.events.poll(200,
                        TimeUnit.MILLISECONDS);
                if (ev == null || "__dead__".equals(ev.kind)
                        || "reset".equals(ev.kind)) {
                    if (ev != null && "__dead__".equals(ev.kind)) {
                        break;
                    }
                    continue;
                }
                for (String line : lineBuffer.feed(ev.body, ev.endBody)) {
                    ChatEvent ce = parseEventLine(line);
                    if (ce == null) {
                        continue;
                    }
                    if (!ce.name.startsWith("message.user")) {
                        for (MediaCollect.Candidate cand
                                : MediaCollect.collectCandidates(ce.raw)) {
                            bag.add(cand);
                        }
                    }
                    if (ce.done && !ce.textDelta.isEmpty()
                            && text.length() == 0) {
                        text.append(ce.textDelta);
                        notifyListener(listener, ce.textDelta);
                    }
                }
            }
        }
        if (expectedCandidates(bag, attachments).isEmpty() && !conn.dead) {
            // history 兜底：先按 node_id 匹配本轮，匹配不到取最后一轮
            // （session 为本端独占，最后一轮即本轮）
            pollHistoryMedia(conn, sessionId, nodeId, bag, true);
        }
        List<MediaCollect.Candidate> chosen =
                expectedCandidates(bag, attachments);
        String finalText = text.toString().trim();
        if (!chosen.isEmpty()) {
            finalText = MediaCollect.stripMediaPlaceholders(finalText);
        }
        if (timedOut && finalText.isEmpty() && chosen.isEmpty()) {
            throw new Exception("协议对话超时（" + "未收到回复）");
        }
        TurnOutcome outcome = new TurnOutcome();
        outcome.text = finalText;
        outcome.candidates = chosen;
        return outcome;
    }

    private static void notifyListener(Listener listener, String delta) {
        if (listener == null || delta == null || delta.isEmpty()) {
            return;
        }
        try {
            listener.onText(delta);
        } catch (RuntimeException ignored) {
            // 回调异常不打断协议流程
        }
    }

    private static List<MediaCollect.Candidate> expectedCandidates(
            MediaCollect.Bag bag, AttachmentResult attachments) {
        List<MediaCollect.Candidate> cands = MediaCollect.filterUploaded(
                bag.items, attachments.uploadedPaths);
        List<MediaCollect.Candidate> out =
                new ArrayList<MediaCollect.Candidate>();
        for (MediaCollect.Candidate c : cands) {
            if ("data".equals(c.sourceType)) {
                String payload = c.value.contains(",")
                        ? c.value.substring(c.value.indexOf(',') + 1)
                        : c.value;
                String prefix = payload.substring(0,
                        Math.min(64, payload.length()));
                if (attachments.refDataPrefixes.contains(prefix)) {
                    continue; // 内联参考图回显不是生成结果
                }
            }
            out.add(c);
        }
        return out;
    }

    private static void pollHistoryMedia(Conn conn, String sessionId,
                                         String nodeId,
                                         MediaCollect.Bag bag,
                                         boolean fallbackLatest) {
        try {
            String path = "/chat/history?limit=60&session_id="
                    + ProxyNet.percentEncode(sessionId, false);
            UnaryResponse resp = conn.unary("GET", path, new byte[0], 10000);
            if (resp.status < 200 || resp.status >= 300) {
                return;
            }
            Object hist = Json.parseQuiet(
                    new String(resp.body, StandardCharsets.UTF_8));
            if (hist == null) {
                return;
            }
            for (MediaCollect.Candidate cand
                    : MediaCollect.extractFromHistory(hist, nodeId,
                            fallbackLatest)) {
                bag.add(cand);
            }
        } catch (Exception ignored) {
            // history 兜底失败不致命
        }
    }

    // ---------- 参考图附件：小图内联，大图 /fs/write 分片 ----------

    private static final class AttachmentResult {
        List<Object> items = new ArrayList<Object>();
        List<String> uploadedPaths = new ArrayList<String>();
        Set<String> refDataPrefixes = new HashSet<String>();
    }

    private static AttachmentResult buildAttachments(Conn conn,
                                                     List<byte[]> refImages,
                                                     List<String> refMimes)
            throws Exception {
        AttachmentResult out = new AttachmentResult();
        if (refImages == null || refImages.isEmpty()) {
            return out;
        }
        long inlineTotal = 0;
        for (int idx = 0; idx < refImages.size(); idx++) {
            byte[] data = refImages.get(idx);
            if (data == null || data.length == 0) {
                throw new Exception("参考图为空（第 " + (idx + 1) + " 张）");
            }
            String mime = refMimes != null && idx < refMimes.size()
                    ? refMimes.get(idx) : null;
            if (mime == null || mime.trim().isEmpty()) {
                mime = MediaCollect.detectMimeFromMagic(data);
            }
            if (mime == null) {
                mime = "image/png";
            }
            String filename = "ref." + extForMime(mime);
            if (mime.startsWith("image/")
                    && data.length <= INLINE_IMAGE_SINGLE_MAX
                    && inlineTotal + data.length <= INLINE_IMAGE_TOTAL_MAX) {
                inlineTotal += data.length;
                String b64 = Base64.getEncoder().encodeToString(data);
                out.refDataPrefixes.add(b64.substring(0,
                        Math.min(64, b64.length())));
                Map<String, Object> item = Json.obj();
                item.put("type", "image");
                item.put("mime_type", mime);
                item.put("data_base64", b64);
                item.put("filename", filename);
                out.items.add(item);
                continue;
            }
            String tag = UUID.randomUUID().toString().replace("-", "")
                    .substring(0, 6);
            String rel = MediaCollect.UPLOAD_DIR + "/ref_" + idx + "_" + tag
                    + "." + extForMime(mime);
            uploadBytes(conn, rel, filename, data);
            out.uploadedPaths.add(rel);
            Map<String, Object> item = Json.obj();
            item.put("type", "file_ref");
            item.put("mime_type", mime);
            item.put("path", rel);
            item.put("filename", filename);
            out.items.add(item);
        }
        return out;
    }

    private static String extForMime(String mime) {
        String m = mime == null ? "" : mime.toLowerCase();
        if (m.equals("image/jpeg")) {
            return "jpg";
        }
        if (m.equals("image/svg+xml")) {
            return "svg";
        }
        int slash = m.indexOf('/');
        if (slash >= 0) {
            String sub = m.substring(slash + 1).replaceAll("[^a-z0-9]", "");
            if (!sub.isEmpty() && sub.length() <= 8) {
                return sub;
            }
        }
        return "bin";
    }

    /** file_ref 附件在 prompt 尾部附清单（agent 按路径取参考素材）。 */
    private static String appendUploadedManifest(String prompt,
                                                 List<Object> items) {
        List<String> lines = new ArrayList<String>();
        for (Object itemObj : items) {
            Map<String, Object> item = Json.asMap(itemObj);
            if (item == null || !"file_ref".equals(Json.str(item, "type"))) {
                continue;
            }
            String rel = Json.str(item, "path");
            if (rel == null) {
                continue;
            }
            while (rel.startsWith("/")) {
                rel = rel.substring(1);
            }
            if (rel.isEmpty() || prompt.contains(rel)) {
                continue;
            }
            String filename = Json.str(item, "filename");
            String mime = Json.str(item, "mime_type");
            lines.add("- " + (filename != null ? filename : rel)
                    + " (" + (mime != null ? mime : "application/octet-stream")
                    + ")：/" + rel + "（工作区相对路径：" + rel + "）");
        }
        if (lines.isEmpty()) {
            return prompt;
        }
        StringBuilder block = new StringBuilder("[已上传至工作区的参考附件]");
        for (String line : lines) {
            block.append('\n').append(line);
        }
        return prompt.trim().isEmpty() ? block.toString()
                : prompt.trim() + "\n\n" + block.toString();
    }

    private static int fsWrite(Conn conn, String path, byte[] data,
                               boolean overwrite, boolean append,
                               boolean createParent) throws Exception {
        Map<String, Object> body = Json.obj();
        body.put("path", path);
        body.put("data_base64", Base64.getEncoder().encodeToString(data));
        body.put("overwrite", Boolean.valueOf(overwrite));
        body.put("append", Boolean.valueOf(append));
        body.put("create_parent", Boolean.valueOf(createParent));
        UnaryResponse resp = conn.unary("POST", "/fs/write",
                Json.stringify(body).getBytes(StandardCharsets.UTF_8), 45000);
        return resp.status;
    }

    /**
     * 分片 POST /fs/write 上传到工作区（256KB/片，append 续写）。
     * 首片 400 时换相对路径重试；续片 400 且总量 ≤8MB 时整文件单写兜底。
     */
    private static void uploadBytes(Conn conn, String relPath,
                                    String filename, byte[] data)
            throws Exception {
        String writePath = "/" + relPath;
        int chunks = Math.max(1,
                (data.length + FS_WRITE_CHUNK - 1) / FS_WRITE_CHUNK);
        for (int idx = 0; idx < chunks; idx++) {
            int from = idx * FS_WRITE_CHUNK;
            int to = Math.min(data.length, from + FS_WRITE_CHUNK);
            byte[] chunk = new byte[to - from];
            System.arraycopy(data, from, chunk, 0, chunk.length);
            int status = fsWrite(conn, writePath, chunk, idx == 0, idx > 0,
                    idx == 0);
            if (status == 400 && idx == 0 && !writePath.equals(relPath)) {
                status = fsWrite(conn, relPath, chunk, true, false, true);
                if (status >= 200 && status < 300) {
                    writePath = relPath;
                }
            }
            if (status == 400 && idx > 0) {
                if (data.length > FS_SINGLE_WRITE_MAX) {
                    throw new Exception("参考图「" + filename
                            + "」分片上传失败 HTTP 400");
                }
                status = fsWrite(conn, writePath, data, true, false, true);
                if (status == 400 && !writePath.equals(relPath)) {
                    status = fsWrite(conn, relPath, data, true, false, true);
                }
                if (status < 200 || status >= 300) {
                    throw new Exception("参考图「" + filename
                            + "」上传失败 HTTP " + status);
                }
                return;
            }
            if (status < 200 || status >= 300) {
                throw new Exception("参考图「" + filename
                        + "」上传失败 HTTP " + status);
            }
        }
    }

    // ---------- 媒体字节拉回 ----------

    private static int maxBytesForKind(String kind) {
        if ("image".equals(kind)) {
            return 15 * 1024 * 1024;
        }
        if ("video".equals(kind)) {
            return 100 * 1024 * 1024;
        }
        return 32 * 1024 * 1024;
    }

    private static List<Media> resolveMedia(Conn conn,
                                            List<MediaCollect.Candidate> cands,
                                            String cookieHeader,
                                            ProxyNet.Proxy proxy) {
        List<Media> out = new ArrayList<Media>();
        Set<String> seenDataHashes = new HashSet<String>();
        int limit = Math.min(cands.size(), 12);
        for (int i = 0; i < limit; i++) {
            MediaCollect.Candidate cand = cands.get(i);
            Media media = new Media();
            media.mime = cand.mime;
            if ("http".equals(cand.sourceType)
                    || "daemon".equals(cand.sourceType)) {
                media.url = cand.value;
            } else {
                media.url = cand.fallbackUrl;
            }
            try {
                resolveCandidateBytes(conn, cand, media, cookieHeader, proxy);
            } catch (Exception ignored) {
                // 拉取失败保留 url 引用，data 为空，调用方决定如何呈现
            }
            if (media.data != null && media.data.length > 0) {
                if (media.mime == null) {
                    media.mime = MediaCollect.detectMimeFromMagic(media.data);
                }
                if (media.mime == null) {
                    media.mime = MediaCollect.inferMimeFromExt(
                            cand.value == null ? "" : cand.value);
                }
                if (media.mime == null) {
                    media.mime = "application/octet-stream";
                }
                String hash = Base64.getEncoder().encodeToString(
                        Noise.sha256(media.data));
                if (!seenDataHashes.add(hash)) {
                    continue; // 同一成品多形态回流，去重
                }
            }
            out.add(media);
        }
        return out;
    }

    private static void resolveCandidateBytes(Conn conn,
                                              MediaCollect.Candidate cand,
                                              Media media,
                                              String cookieHeader,
                                              ProxyNet.Proxy proxy)
            throws Exception {
        int maxBytes = maxBytesForKind(cand.kind);
        if ("data".equals(cand.sourceType)) {
            Object[] parsed = MediaCollect.parseDataUrl(cand.value);
            if (parsed != null) {
                media.data = (byte[]) parsed[1];
                if (media.mime == null) {
                    media.mime = (String) parsed[0];
                }
            }
            return;
        }
        if ("http".equals(cand.sourceType)) {
            Downloaded dl = downloadBytes(cand.value, cookieHeader, proxy,
                    maxBytes);
            media.data = dl.data;
            if (media.mime == null) {
                media.mime = dl.mime;
            }
            return;
        }
        // daemon 路径
        long timeout = "video".equals(cand.kind) ? 180000 : 60000;
        MediaCollect.DaemonPayload got = fetchDaemonBytes(conn, cand.value,
                maxBytes, "image".equals(cand.kind), timeout);
        if (got != null) {
            media.data = got.data;
            if (media.mime == null) {
                media.mime = got.mime;
            }
            return;
        }
        if (cand.fallbackUrl != null) {
            Downloaded dl = downloadBytes(cand.fallbackUrl, cookieHeader,
                    proxy, maxBytes);
            media.data = dl.data;
            media.url = cand.fallbackUrl;
            if (media.mime == null) {
                media.mime = dl.mime;
            }
        }
    }

    /**
     * daemon 路径拉字节：GET /fs/raw/&lt;rel&gt; → POST /fs/read（两种 path
     * 形态）→（图片可选）GET /fs/thumbnail/&lt;rel&gt;；rel 与 workspace/
     * 前缀互试。
     */
    private static MediaCollect.DaemonPayload fetchDaemonBytes(
            Conn conn, String rel, int maxBytes, boolean allowThumbnail,
            long timeoutMs) {
        List<String> cands = new ArrayList<String>();
        cands.add(rel);
        if (rel.startsWith("workspace/")) {
            cands.add(rel.substring("workspace/".length()));
        } else if (!rel.isEmpty()) {
            cands.add("workspace/" + rel);
        }
        Set<String> seen = new HashSet<String>();
        for (String cand : cands) {
            if (cand.isEmpty() || !seen.add(cand)) {
                continue;
            }
            StringBuilder encoded = new StringBuilder();
            for (String seg : cand.split("/")) {
                if (seg.isEmpty()) {
                    continue;
                }
                if (encoded.length() > 0) {
                    encoded.append('/');
                }
                encoded.append(ProxyNet.percentEncode(seg, false));
            }
            List<Object[]> attempts = new ArrayList<Object[]>();
            attempts.add(new Object[]{"GET", "/fs/raw/" + encoded, null});
            Map<String, Object> readAbs = Json.obj();
            readAbs.put("path", "/" + cand);
            attempts.add(new Object[]{"POST", "/fs/read", readAbs});
            Map<String, Object> readRel = Json.obj();
            readRel.put("path", cand);
            attempts.add(new Object[]{"POST", "/fs/read", readRel});
            if (allowThumbnail) {
                attempts.add(new Object[]{"GET",
                        "/fs/thumbnail/" + encoded, null});
            }
            for (Object[] attempt : attempts) {
                try {
                    String verb = (String) attempt[0];
                    String path = (String) attempt[1];
                    byte[] body = attempt[2] == null ? new byte[0]
                            : Json.stringify(attempt[2])
                                    .getBytes(StandardCharsets.UTF_8);
                    UnaryResponse resp = conn.unary(verb, path, body,
                            timeoutMs);
                    if (resp.status >= 200 && resp.status < 300) {
                        MediaCollect.DaemonPayload got =
                                MediaCollect.extractDaemonPayloadBytes(
                                        resp.body, maxBytes);
                        if (got != null) {
                            if (got.mime == null) {
                                String inferred =
                                        MediaCollect.inferMimeFromExt(cand);
                                got.mime = inferred != null ? inferred
                                        : "application/octet-stream";
                            }
                            return got;
                        }
                    }
                } catch (Exception ignored) {
                    // 试下一种形态
                }
            }
        }
        return null;
    }

    private static final class Downloaded {
        byte[] data;
        String mime;
    }

    private static boolean isFirstParty(String url) {
        try {
            String host = new java.net.URI(url).getHost();
            if (host == null) {
                return false;
            }
            host = host.toLowerCase();
            return host.equals("muse.ai") || host.equals("meta.ai")
                    || host.equals("metaaivm.com")
                    || host.endsWith(".muse.ai") || host.endsWith(".meta.ai")
                    || host.endsWith(".metaaivm.com");
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * 下载 http(s) 媒体（走账号代理）。media_grant 直链自带授权不带 cookie；
     * 仅第一方域带 cookie；拒绝 localhost/私网字面 IP。
     */
    private static Downloaded downloadBytes(String url, String cookieHeader,
                                            ProxyNet.Proxy proxy,
                                            int maxBytes) throws Exception {
        java.net.URI uri = new java.net.URI(url);
        String scheme = uri.getScheme() == null ? ""
                : uri.getScheme().toLowerCase();
        if (!scheme.equals("http") && !scheme.equals("https")
                || uri.getHost() == null) {
            throw new Exception("不支持的媒体地址: "
                    + url.substring(0, Math.min(80, url.length())));
        }
        String host = uri.getHost().toLowerCase();
        if (host.equals("localhost") || host.endsWith(".local")) {
            throw new Exception("媒体地址指向内网，已拒绝");
        }
        if (isIpLiteral(host)) {
            java.net.InetAddress ip = java.net.InetAddress.getByName(host);
            if (ip.isSiteLocalAddress() || ip.isLoopbackAddress()
                    || ip.isLinkLocalAddress()) {
                throw new Exception("媒体地址指向内网，已拒绝");
            }
        }
        Map<String, String> headers = new LinkedHashMap<String, String>();
        headers.put("User-Agent", "Mozilla/5.0");
        headers.put("Accept", "*/*");
        if (cookieHeader != null && !cookieHeader.isEmpty()
                && !url.contains("media_grant=") && isFirstParty(url)) {
            headers.put("Cookie", cookieHeader);
            headers.put("Origin", MUSE_ORIGIN);
            headers.put("Referer", MUSE_ORIGIN + "/");
        }
        ProxyNet.HttpResponse resp = ProxyNet.httpRequest("GET", url, headers,
                null, proxy, 60000, maxBytes, true);
        if (resp.status < 200 || resp.status >= 300) {
            throw new Exception("媒体下载失败 HTTP " + resp.status);
        }
        if (resp.body.length == 0) {
            throw new Exception("媒体下载为空");
        }
        Downloaded out = new Downloaded();
        out.data = resp.body;
        String ctype = resp.header("content-type");
        if (ctype != null) {
            ctype = ctype.split(";", 2)[0].trim().toLowerCase();
            if (!ctype.isEmpty()) {
                out.mime = ctype;
            }
        }
        if (out.mime == null) {
            out.mime = MediaCollect.detectMimeFromMagic(resp.body);
        }
        if (out.mime == null) {
            out.mime = MediaCollect.inferMimeFromExt(
                    uri.getPath() == null ? "" : uri.getPath());
        }
        if (out.mime == null) {
            out.mime = "application/octet-stream";
        }
        return out;
    }

    private static boolean isIpLiteral(String host) {
        if (host.contains(":")) {
            return true; // IPv6 字面量（URI 已去掉方括号）
        }
        String[] parts = host.split("\\.");
        if (parts.length != 4) {
            return false;
        }
        for (String part : parts) {
            if (part.isEmpty() || part.length() > 3) {
                return false;
            }
            for (int i = 0; i < part.length(); i++) {
                if (!Character.isDigit(part.charAt(i))) {
                    return false;
                }
            }
        }
        return true;
    }
}
