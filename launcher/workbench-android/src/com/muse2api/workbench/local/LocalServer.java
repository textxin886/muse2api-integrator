package com.muse2api.workbench.local;

import android.content.Context;
import android.content.res.AssetManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 本地模式 HTTP 服务：ServerSocket 只绑 127.0.0.1（不出手机、不对局域网
 * 开放），端口优先 18610，被占用自动换端口并由 MainActivity 告知 WebView。
 * 静态文件从 APK assets/web/ 提供（构建时 build_apk.py 从 shell/web 拷贝），
 * API 形状照服务器版 shell/api/main.py + console.py，前端零改动复用。
 * 本地模式免密：/api/auth/status 直接返回已登录形状（服务只绑回环，
 * 只有本机 App 能访问）。cookie 不进日志（本类不打请求日志）。
 */
public final class LocalServer {
    private final Context ctx;
    private final LocalStore store;
    private final LocalEngine engine;
    private final String versionName;
    private ServerSocket socket;
    private ExecutorService pool;
    private volatile boolean running;
    private int port = -1;

    public LocalServer(Context ctx, String versionName) {
        this.ctx = ctx.getApplicationContext();
        this.store = LocalStore.get(ctx);
        this.engine = new LocalEngine(store);
        this.versionName = versionName == null ? "" : versionName;
    }

    public LocalStore store() {
        return store;
    }

    /** 启动（幂等）：返回实际端口。18610 占用则依次试到 18619，再随机。 */
    public synchronized int start() throws IOException {
        if (running && socket != null && !socket.isClosed()) return port;
        IOException last = null;
        for (int p = 18610; p <= 18619; p++) {
            try {
                socket = new ServerSocket(p, 50,
                        InetAddress.getByName("127.0.0.1"));
                break;
            } catch (IOException e) {
                last = e;
                socket = null;
            }
        }
        if (socket == null) {
            try {
                socket = new ServerSocket(0, 50,
                        InetAddress.getByName("127.0.0.1"));
            } catch (IOException e) {
                throw last != null ? last : e;
            }
        }
        port = socket.getLocalPort();
        running = true;
        pool = Executors.newCachedThreadPool();
        final ServerSocket ss = socket;
        Thread accept = new Thread(() -> {
            while (running && !ss.isClosed()) {
                try {
                    final Socket client = ss.accept();
                    pool.execute(() -> handle(client));
                } catch (IOException e) {
                    if (running && !ss.isClosed()) {
                        // 单次 accept 失败不退出服务
                        try {
                            Thread.sleep(100);
                        } catch (InterruptedException ignored) {
                        }
                    }
                }
            }
        }, "local-server-accept");
        accept.setDaemon(true);
        accept.start();
        return port;
    }

    public synchronized void stop() {
        running = false;
        if (socket != null) {
            try {
                socket.close();
            } catch (IOException ignored) {
            }
            socket = null;
        }
        if (pool != null) pool.shutdownNow();
    }

    public int port() {
        return port;
    }

    public String baseUrl() {
        return "http://127.0.0.1:" + port;
    }

    // ------------------------------------------------------------ HTTP 层
    private static final class Response {
        int code = 200;
        String type = "application/json; charset=utf-8";
        byte[] body = new byte[0];
        final Map<String, String> headers = new HashMap<>();
    }

    private static Response json(JSONObject o) {
        return json(o, 200);
    }

    private static Response json(JSONObject o, int code) {
        Response r = new Response();
        r.code = code;
        try {
            r.body = o.toString().getBytes("UTF-8");
        } catch (Exception e) {
            r.body = "{}".getBytes();
        }
        return r;
    }

    private static Response err(int code, String msg) {
        JSONObject o = new JSONObject();
        LocalStore.put(o, "detail", msg);
        return json(o, code);
    }

    private void handle(Socket client) {
        try {
            client.setSoTimeout(120000);
            InputStream in = new BufferedInputStream(client.getInputStream());
            String head = readHead(in);
            if (head == null) return;
            String[] lines = head.split("\r\n");
            if (lines.length == 0) return;
            String[] first = lines[0].split(" ");
            if (first.length < 2) return;
            String method = first[0].toUpperCase(Locale.ROOT);
            String target = first[1];
            Map<String, String> headers = new HashMap<>();
            for (int i = 1; i < lines.length; i++) {
                int colon = lines[i].indexOf(':');
                if (colon > 0) {
                    headers.put(lines[i].substring(0, colon).trim()
                                    .toLowerCase(Locale.ROOT),
                            lines[i].substring(colon + 1).trim());
                }
            }
            OutputStream out = client.getOutputStream();
            if ("100-continue".equalsIgnoreCase(headers.get("expect"))) {
                out.write("HTTP/1.1 100 Continue\r\n\r\n".getBytes("UTF-8"));
                out.flush();
            }
            byte[] body = new byte[0];
            String lenStr = headers.get("content-length");
            if (lenStr != null) {
                int len = Integer.parseInt(lenStr.trim());
                if (len < 0 || len > 96 * 1024 * 1024) {
                    writeResponse(out, err(413, "请求体过大"), false);
                    return;
                }
                body = readExact(in, len);
            } else if ("chunked".equalsIgnoreCase(
                    headers.get("transfer-encoding"))) {
                body = readChunked(in);
            }
            String path = target;
            String query = "";
            int q = target.indexOf('?');
            if (q >= 0) {
                path = target.substring(0, q);
                query = target.substring(q + 1);
            }
            path = URLDecoder.decode(path, "UTF-8");
            Map<String, String> params = parseQuery(query);
            Response resp;
            try {
                resp = route(method, path, params, body, headers);
            } catch (IllegalArgumentException e) {
                resp = err(400, e.getMessage() == null
                        ? "请求格式不对" : e.getMessage());
            } catch (Exception e) {
                resp = err(500, "本地服务出错："
                        + (e.getMessage() == null ? e.toString()
                        : e.getMessage()));
            }
            writeResponse(out, resp, "HEAD".equals(method));
        } catch (Exception ignored) {
            // 连接级错误（客户端断开等）静默关闭
        } finally {
            try {
                client.close();
            } catch (IOException ignored) {
            }
        }
    }

    private static String readHead(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        int state = 0;
        int b;
        while ((b = in.read()) >= 0) {
            bos.write(b);
            if (bos.size() > 65536) return null;
            if (state == 0 && b == '\r') state = 1;
            else if (state == 1 && b == '\n') state = 2;
            else if (state == 2 && b == '\r') state = 3;
            else if (state == 3 && b == '\n') break;
            else state = b == '\r' ? 1 : 0;
        }
        if (bos.size() == 0) return null;
        return new String(bos.toByteArray(), "UTF-8");
    }

    private static byte[] readExact(InputStream in, int len)
            throws IOException {
        byte[] buf = new byte[len];
        int n = 0;
        while (n < len) {
            int r = in.read(buf, n, len - n);
            if (r < 0) break;
            n += r;
        }
        if (n == len) return buf;
        byte[] out = new byte[n];
        System.arraycopy(buf, 0, out, 0, n);
        return out;
    }

    private static byte[] readChunked(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        while (true) {
            String line = readLine(in);
            if (line == null) break;
            int size = Integer.parseInt(line.trim().split(";")[0], 16);
            if (size == 0) {
                readLine(in);
                break;
            }
            bos.write(readExact(in, size));
            readLine(in);
            if (bos.size() > 96 * 1024 * 1024) break;
        }
        return bos.toByteArray();
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        int b;
        boolean any = false;
        while ((b = in.read()) >= 0) {
            any = true;
            if (b == '\n') break;
            if (b != '\r') bos.write(b);
        }
        return any ? new String(bos.toByteArray(), "UTF-8") : null;
    }

    private static Map<String, String> parseQuery(String query) {
        Map<String, String> out = new HashMap<>();
        if (query == null || query.isEmpty()) return out;
        for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            try {
                if (eq > 0) {
                    out.put(URLDecoder.decode(pair.substring(0, eq), "UTF-8"),
                            URLDecoder.decode(pair.substring(eq + 1), "UTF-8"));
                } else if (!pair.isEmpty()) {
                    out.put(URLDecoder.decode(pair, "UTF-8"), "");
                }
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    private static void writeResponse(OutputStream out, Response r,
                                      boolean headOnly) throws IOException {
        String reason;
        switch (r.code) {
            case 200: reason = "OK"; break;
            case 206: reason = "Partial Content"; break;
            case 302: reason = "Found"; break;
            case 400: reason = "Bad Request"; break;
            case 401: reason = "Unauthorized"; break;
            case 403: reason = "Forbidden"; break;
            case 404: reason = "Not Found"; break;
            case 413: reason = "Payload Too Large"; break;
            case 416: reason = "Range Not Satisfiable"; break;
            default: reason = "Internal Server Error";
        }
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(r.code).append(' ').append(reason)
                .append("\r\n");
        sb.append("Content-Type: ").append(r.type).append("\r\n");
        sb.append("Content-Length: ").append(r.body.length).append("\r\n");
        sb.append("Cache-Control: no-store\r\n");
        sb.append("Connection: close\r\n");
        for (Map.Entry<String, String> e : r.headers.entrySet()) {
            sb.append(e.getKey()).append(": ").append(e.getValue())
                    .append("\r\n");
        }
        sb.append("\r\n");
        out.write(sb.toString().getBytes("UTF-8"));
        if (!headOnly && r.body.length > 0) out.write(r.body);
        out.flush();
    }

    // ------------------------------------------------------------ 路由
    private Response route(String method, String path,
                           Map<String, String> params, byte[] body,
                           Map<String, String> headers) throws Exception {
        if (path.startsWith("/api/") || path.equals("/healthz")
                || path.equals("/readyz")) {
            return api(method, path, params, parseBody(body));
        }
        if (path.startsWith("/media/")) {
            return mediaFile(path.substring("/media/".length()),
                    headers.get("range"));
        }
        if ("GET".equals(method) || "HEAD".equals(method)) {
            return staticFile(path, params);
        }
        return err(404, "接口不存在");
    }

    private static JSONObject parseBody(byte[] body) {
        if (body == null || body.length == 0) return new JSONObject();
        try {
            String s = new String(body, "UTF-8").trim();
            if (s.isEmpty()) return new JSONObject();
            Object v = new org.json.JSONTokener(s).nextValue();
            if (v instanceof JSONObject) return (JSONObject) v;
            JSONObject o = new JSONObject();
            LocalStore.put(o, "_value", v);
            return o;
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private Response staticFile(String path, Map<String, String> params) {
        if ("/canvas.html".equals(path) || "/canvas".equals(path)) {
            if (!params.containsKey("embed")) {
                Response r = new Response();
                r.code = 302;
                r.type = "text/html; charset=utf-8";
                r.headers.put("Location", "/#/canvas");
                return r;
            }
            path = "/canvas.html";
        }
        if ("/".equals(path)) path = "/index.html";
        String rel = path.startsWith("/") ? path.substring(1) : path;
        if (rel.contains("..") || rel.contains("\\")) {
            return err(404, "文件不存在");
        }
        AssetManager am = ctx.getAssets();
        try (InputStream in = am.open("web/" + rel)) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            Response r = new Response();
            r.body = bos.toByteArray();
            r.type = staticMime(rel);
            return r;
        } catch (IOException e) {
            // SPA hash 路由不走这里；未知静态路径给 404 JSON 不白屏
            return err(404, "文件不存在：" + rel);
        }
    }

    private static String staticMime(String name) {
        String s = name.toLowerCase(Locale.ROOT);
        if (s.endsWith(".html")) return "text/html; charset=utf-8";
        if (s.endsWith(".js")) return "text/javascript; charset=utf-8";
        if (s.endsWith(".css")) return "text/css; charset=utf-8";
        if (s.endsWith(".json")) return "application/json; charset=utf-8";
        if (s.endsWith(".svg")) return "image/svg+xml";
        if (s.endsWith(".ico")) return "image/x-icon";
        return LocalEngine.mimeOf(s);
    }

    private Response mediaFile(String name, String range) throws Exception {
        String safe = new File(name).getName();
        File f = new File(store.mediaDir, safe);
        if (!f.isFile()) return err(404, "媒体不存在");
        long total = f.length();
        long start = 0;
        long end = total - 1;
        boolean partial = false;
        if (range != null && range.startsWith("bytes=")) {
            String spec = range.substring(6).split(",")[0].trim();
            int dash = spec.indexOf('-');
            if (dash >= 0) {
                try {
                    String a = spec.substring(0, dash).trim();
                    String b = spec.substring(dash + 1).trim();
                    if (!a.isEmpty()) start = Long.parseLong(a);
                    if (!b.isEmpty()) end = Long.parseLong(b);
                    if (a.isEmpty() && !b.isEmpty()) {
                        start = Math.max(0, total - Long.parseLong(b));
                        end = total - 1;
                    }
                    partial = true;
                } catch (NumberFormatException ignored) {
                }
            }
        }
        if (start > end || start >= total) {
            Response r = err(416, "范围不对");
            r.headers.put("Content-Range", "bytes */" + total);
            return r;
        }
        end = Math.min(end, total - 1);
        int len = (int) (end - start + 1);
        byte[] data = new byte[len];
        try (FileInputStream in = new FileInputStream(f)) {
            long skipped = in.skip(start);
            int n = 0;
            while (n < len) {
                int r = in.read(data, n, len - n);
                if (r < 0) break;
                n += r;
            }
            if (skipped < start) return err(500, "媒体读取失败");
        }
        Response r = new Response();
        r.code = partial ? 206 : 200;
        r.type = LocalEngine.mimeOf(safe);
        r.body = data;
        r.headers.put("Accept-Ranges", "bytes");
        if (partial) {
            r.headers.put("Content-Range",
                    "bytes " + start + "-" + end + "/" + total);
        }
        return r;
    }

    // ------------------------------------------------------------ API
    private static void put(JSONObject o, String k, Object v) {
        LocalStore.put(o, k, v);
    }

    private JSONObject healthObj() {
        JSONObject o = new JSONObject();
        put(o, "shell", "ok");
        put(o, "kernel", "protocol");
        put(o, "accounts", store.rawAccounts().size());
        put(o, "local", true);
        return o;
    }

    private Response api(String method, String path,
                         Map<String, String> params, JSONObject body)
            throws Exception {
        String[] seg = path.split("/");  // ["", "api", ...]

        // 健康/鉴权（本地免密：只绑回环，返回已登录形状）
        if ("/api/health".equals(path) || "/healthz".equals(path)
                || "/readyz".equals(path)) {
            if (path.startsWith("/api/")) return json(healthObj());
            JSONObject o = new JSONObject();
            put(o, "status", "ok");
            put(o, "kernel", "protocol");
            return json(o);
        }
        if ("/api/auth/status".equals(path)) {
            JSONObject o = new JSONObject();
            put(o, "has_password", true);
            put(o, "authed", true);
            put(o, "local", true);
            return json(o);
        }
        if (path.startsWith("/api/auth/")) {
            JSONObject o = new JSONObject();
            put(o, "ok", true);
            put(o, "local", true);
            put(o, "note", "本地模式免密，无需登录/改密");
            return json(o);
        }
        if ("/api/status".equals(path)) {
            JSONArray accts = store.enrichedAccounts();
            int usable = 0;
            for (int i = 0; i < accts.length(); i++) {
                JSONObject a = accts.optJSONObject(i);
                if (a != null && a.optBoolean("ok", false)
                        && a.optBoolean("enabled", true)) usable++;
            }
            JSONObject o = new JSONObject();
            put(o, "kernel", "protocol");
            put(o, "accounts", accts.length());
            put(o, "usable", usable);
            return json(o);
        }
        if ("/api/home-summary".equals(path)) return json(homeSummary());

        // 账号池
        if ("/api/accounts".equals(path)) {
            if ("GET".equals(method)) {
                JSONObject o = new JSONObject();
                put(o, "accounts", store.enrichedAccounts());
                return json(o);
            }
            if ("POST".equals(method)) return addAccounts(body);
        }
        if ("/api/accounts/jobs".equals(path)) {
            JSONObject o = new JSONObject();
            put(o, "jobs", engine.accountJobs());
            return json(o);
        }
        if ("/api/accounts/export".equals(path) && "POST".equals(method)) {
            // 本地免密：用户主动导出（含 cookie），形状照服务器版
            Response r = json(store.exportAccounts());
            r.headers.put("Content-Disposition",
                    "attachment; filename=\"muse2api-accounts.json\"");
            return r;
        }
        if ("/api/accounts/import".equals(path) && "POST".equals(method)) {
            JSONArray incoming = null;
            JSONObject data = body.optJSONObject("data");
            if (data != null) incoming = data.optJSONArray("accounts");
            if (incoming == null) incoming = body.optJSONArray("accounts");
            if (incoming == null || incoming.length() == 0) {
                return err(400, "导入文件里没有账号");
            }
            return json(store.importAccounts(incoming));
        }
        if ("/api/accounts/keepalive".equals(path) && "POST".equals(method)) {
            return json(engine.startAccountJob("keepalive", "",
                    () -> engine.keepaliveAll()));
        }
        if (seg.length >= 4 && "accounts".equals(seg[2])) {
            String aid = seg[3];
            if (seg.length == 4 && "PATCH".equals(method)) {
                return patchAccount(aid, body);
            }
            if (seg.length == 4 && "DELETE".equals(method)) {
                JSONObject o = new JSONObject();
                put(o, "ok", store.deleteAccount(aid));
                return json(o);
            }
            if (seg.length == 5 && "test".equals(seg[4])
                    && "POST".equals(method)) {
                if (store.rawAccount(aid) == null) {
                    return err(404, "账号不存在");
                }
                return json(engine.startAccountJob("test", aid,
                        () -> engine.testAccount(aid)));
            }
            if (seg.length == 5 && "quota".equals(seg[4])
                    && "POST".equals(method)) {
                if (store.rawAccount(aid) == null) {
                    return err(404, "账号不存在");
                }
                // 本地暂无额度抓取：验活顺带确认可用，额度保留已知快照
                return json(engine.startAccountJob("quota", aid,
                        () -> engine.testAccount(aid)));
            }
            if (seg.length == 5 && "clear-cooldown".equals(seg[4])
                    && "POST".equals(method)) {
                if (store.rawAccount(aid) == null) {
                    return err(404, "账号不存在");
                }
                return json(store.clearCooldown(aid));
            }
        }

        // 全局代理
        if ("/api/proxy".equals(path)) {
            if ("GET".equals(method)) {
                String g = store.globalProxy();
                JSONObject o = new JSONObject();
                put(o, "has_global", !g.isEmpty());
                put(o, "global_masked", LocalStore.maskProxy(g));
                return json(o);
            }
            if ("PUT".equals(method) || "POST".equals(method)) {
                String val = body.optString("global", "").trim();
                if (!val.isEmpty()) {
                    // 校验格式（本地不真连验证：代理可能只对协议流量可用，
                    // 保存后可用账号验活确认；格式不对不保存）
                    JSONObject normalized = LocalStore.normalizeProxy(val);
                    val = LocalStore.proxyUrlOf(normalized);
                }
                int synced = store.setGlobalProxy(val);
                JSONObject o = new JSONObject();
                put(o, "ok", true);
                put(o, "has_global", !val.isEmpty());
                put(o, "global_masked", LocalStore.maskProxy(val));
                put(o, "synced", synced);
                put(o, "proxy_test", null);
                return json(o);
            }
        }

        // 聊天（群成员/单聊，自动选号，后台任务）
        if ("/api/chat".equals(path) && "POST".equals(method)) {
            return groupChat(body);
        }
        if ("/api/chat/single".equals(path) && "POST".equals(method)) {
            return singleChat(body);
        }

        // 画布
        if ("/api/canvas/workflow".equals(path)) {
            if ("GET".equals(method)) return json(workflow());
            if ("PUT".equals(method) || "POST".equals(method)) {
                if (!(body.optJSONArray("workspaces") instanceof JSONArray)) {
                    return err(400, "画布数据格式不对：缺少 workspaces");
                }
                store.saveCanvas(body);
                JSONObject o = new JSONObject();
                put(o, "ok", true);
                return json(o);
            }
        }
        if ("/api/canvas/image".equals(path) && "POST".equals(method)) {
            return canvasMedia("image", body);
        }
        if ("/api/canvas/video".equals(path) && "POST".equals(method)) {
            return canvasMedia("video", body);
        }
        if (seg.length == 5 && "canvas".equals(seg[2])
                && "task".equals(seg[3]) && "GET".equals(method)) {
            return genTask(seg[4], true);
        }
        if (seg.length == 5 && "gen".equals(seg[2]) && "task".equals(seg[3])
                && "GET".equals(method)) {
            return genTask(seg[4], false);
        }

        // 控制台
        if (path.startsWith("/api/console/")) {
            return consoleApi(method, path, seg, params, body);
        }

        // 任务记录（群任务）
        if ("/api/tasks".equals(path) && "GET".equals(method)) {
            int limit = 50;
            try {
                limit = Integer.parseInt(params.getOrDefault("limit", "50"));
            } catch (Exception ignored) {
            }
            limit = Math.max(1, Math.min(500, limit));
            List<JSONObject> tasks = sortedGroupTasks();
            JSONArray arr = new JSONArray();
            for (int i = 0; i < Math.min(limit, tasks.size()); i++) {
                arr.put(tasks.get(i));
            }
            JSONObject o = new JSONObject();
            put(o, "tasks", arr);
            return json(o);
        }
        if ("/api/tasks/clear".equals(path) && "POST".equals(method)) {
            int keep = Math.max(0, body.optInt("keep", 0));
            JSONObject o = new JSONObject();
            put(o, "ok", true);
            put(o, "cleared", store.clearGroupTasks(keep));
            return json(o);
        }
        if (seg.length == 4 && "tasks".equals(seg[2])
                && "DELETE".equals(method)) {
            if (!store.deleteGroupTask(seg[3])) {
                return err(404, "任务不存在");
            }
            JSONObject o = new JSONObject();
            put(o, "ok", true);
            return json(o);
        }

        // 媒体库
        if ("/api/media".equals(path) && "GET".equals(method)) {
            JSONObject o = new JSONObject();
            put(o, "media", mediaItems());
            return json(o);
        }
        if ("/api/media/delete".equals(path) && "POST".equals(method)) {
            JSONArray names = body.optJSONArray("names");
            int n = 0;
            if (names != null) {
                for (int i = 0; i < names.length(); i++) {
                    File f = new File(store.mediaDir,
                            new File(names.optString(i)).getName());
                    if (f.isFile() && f.delete()) n++;
                }
            }
            JSONObject o = new JSONObject();
            put(o, "ok", true);
            put(o, "deleted", n);
            return json(o);
        }

        // 设置
        if ("/api/settings".equals(path)) {
            if ("GET".equals(method)) return json(settingsObj());
            if ("PUT".equals(method) || "POST".equals(method)) {
                JSONObject vals = new JSONObject();
                JSONObject in = body.optJSONObject("settings");
                JSONArray saved = new JSONArray();
                if (in != null) {
                    for (String k : SETTING_KEYS.keySet()) {
                        if (in.has(k)) {
                            String v = in.optString(k, "")
                                    .replace("\r", "").replace("\n", "")
                                    .trim();
                            put(vals, k, v);
                            saved.put(k);
                        }
                    }
                    String agnesKey = in.optString("AGNES_API_KEY", "")
                            .replace("\r", "").replace("\n", "").trim();
                    if (!agnesKey.isEmpty()) {
                        put(vals, "AGNES_API_KEY", agnesKey);
                        saved.put("AGNES_API_KEY");
                    }
                }
                store.saveSettings(vals);
                JSONObject o = new JSONObject();
                put(o, "ok", true);
                put(o, "saved", saved);
                put(o, "note", "本地模式已保存，立即生效（Agnes 通道本地暂不支持）");
                return json(o);
            }
        }
        if ("/api/settings/reveal-key".equals(path)
                || "/api/settings/reset-key".equals(path)) {
            JSONObject o = new JSONObject();
            put(o, "ok", true);
            put(o, "key", "");
            put(o, "note", "本地模式没有管理密钥（免密，只绑本机回环）");
            return json(o);
        }

        // 台账
        if ("/api/ledger".equals(path)) {
            if ("GET".equals(method)) return json(store.ledger());
            if ("PUT".equals(method) || "POST".equals(method)) {
                store.saveLedger(body);
                JSONObject o = new JSONObject();
                put(o, "ok", true);
                return json(o);
            }
        }

        // 清理任务（本地不支持旁聊清理，形状合理不报错）
        if ("/api/cleanup/status".equals(path)) return json(cleanupStatus());
        if ("/api/cleanup/list".equals(path)) {
            JSONObject o = new JSONObject();
            put(o, "ok", true);
            put(o, "accounts", new JSONArray());
            put(o, "note", "本地模式不支持旁聊清理");
            return json(o);
        }
        if ("/api/cleanup/run".equals(path)) {
            JSONObject o = cleanupStatus();
            put(o, "ok", true);
            put(o, "note", "本地模式不支持旁聊清理，未执行");
            return json(o);
        }

        // 更新（本地随 APK 更新）
        if ("/api/update/check".equals(path)) {
            JSONObject o = new JSONObject();
            put(o, "current", versionName);
            put(o, "latest", versionName);
            put(o, "has_update", false);
            put(o, "name", "");
            put(o, "notes", "本地模式随 APK 更新");
            put(o, "url", "");
            put(o, "assets", new JSONArray());
            put(o, "published_at", "");
            put(o, "error", "");
            return json(o);
        }
        if (path.startsWith("/api/update/")) {
            JSONObject o = new JSONObject();
            put(o, "ok", true);
            put(o, "note", "本地模式随 APK 更新");
            return json(o);
        }

        if ("/api/downloads/account-login".equals(path)) {
            return err(404, "本地模式不用下载登录器：顶栏菜单「本地上号」直接登录入池");
        }
        if (seg.length >= 4 && "protocol".equals(seg[2])) {
            // 会话/文件/审批/空间：本地协议接口未提供，返回空形状不 500
            JSONObject o = new JSONObject();
            put(o, "status", 200);
            put(o, "data", new JSONArray());
            put(o, "note", "本地模式暂不支持该协议端点");
            return json(o);
        }

        // 其余前端可能调用的接口：形状合理的空数据，不 500 不白屏
        JSONObject o = new JSONObject();
        put(o, "ok", true);
        put(o, "accounts", new JSONArray());
        put(o, "tasks", new JSONArray());
        put(o, "media", new JSONArray());
        put(o, "groups", new JSONArray());
        put(o, "jobs", new JSONArray());
        put(o, "note", "本地模式暂不支持该接口");
        return json(o);
    }

    private JSONObject cleanupStatus() {
        JSONObject o = new JSONObject();
        put(o, "enabled", false);
        put(o, "interval_hours", 24);
        put(o, "rule", "本地模式不支持旁聊清理");
        put(o, "last_run", null);
        put(o, "last_trigger", null);
        put(o, "last_result", null);
        put(o, "running", false);
        put(o, "next_due", null);
        put(o, "due", false);
        return o;
    }

    private JSONObject homeSummary() {
        JSONArray accts = store.enrichedAccounts();
        JSONObject o = new JSONObject();
        put(o, "health", healthObj());
        put(o, "accounts", accts);
        put(o, "quota", quotaOverview(accts));
        put(o, "groups", store.groups().length());
        String g = store.globalProxy();
        JSONObject proxy = new JSONObject();
        put(proxy, "has_global", !g.isEmpty());
        put(proxy, "global_masked", LocalStore.maskProxy(g));
        put(o, "proxy", proxy);
        JSONArray tasks = new JSONArray();
        List<JSONObject> sorted = sortedGroupTasks();
        for (int i = 0; i < Math.min(100, sorted.size()); i++) {
            tasks.put(sorted.get(i));
        }
        put(o, "tasks", tasks);
        put(o, "media", mediaItems());
        put(o, "cleanup", cleanupStatus());
        return o;
    }

    private List<JSONObject> sortedGroupTasks() {
        JSONArray arr = store.groupTasks();
        List<JSONObject> out = new ArrayList<>();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject t = arr.optJSONObject(i);
            if (t != null) out.add(t);
        }
        Collections.sort(out, new Comparator<JSONObject>() {
            @Override
            public int compare(JSONObject x, JSONObject y) {
                return Long.compare(y.optLong("created_at"),
                        x.optLong("created_at"));
            }
        });
        return out;
    }

    private JSONArray mediaItems() {
        JSONArray items = new JSONArray();
        File[] files = store.mediaDir.listFiles();
        if (files == null) return items;
        List<File> list = new ArrayList<>();
        for (File f : files) if (f.isFile()) list.add(f);
        Collections.sort(list, new Comparator<File>() {
            @Override
            public int compare(File x, File y) {
                return Long.compare(y.lastModified(), x.lastModified());
            }
        });
        for (File f : list) {
            JSONObject o = new JSONObject();
            put(o, "name", f.getName());
            put(o, "size", f.length());
            put(o, "mtime", f.lastModified() / 1000);
            put(o, "url", "/media/" + f.getName());
            items.put(o);
        }
        return items;
    }

    // ------------------------------------------------------------ 账号增改
    private Response addAccounts(JSONObject body) {
        String batch = body.optString("batch", "").trim();
        Object proxyIn = body.has("proxy") ? body.opt("proxy") : null;
        boolean explicitProxy = proxyIn != null
                && proxyIn != JSONObject.NULL
                && !(proxyIn instanceof JSONObject
                && ((JSONObject) proxyIn).optString("server").isEmpty())
                && !(proxyIn instanceof String
                && ((String) proxyIn).trim().isEmpty());
        if (!batch.isEmpty()) {
            // 批量：每行「标签 | cookie串」（前端占位格式）
            JSONArray added = new JSONArray();
            int count = 0;
            StringBuilder warn = new StringBuilder();
            for (String line : batch.split("\n")) {
                String s = line.trim();
                if (s.isEmpty()) continue;
                String label = "";
                String cookie = s;
                int bar = s.indexOf('|');
                if (bar > 0 && !s.substring(0, bar).contains("=")) {
                    label = s.substring(0, bar).trim();
                    cookie = s.substring(bar + 1).trim();
                }
                try {
                    JSONObject one = new JSONObject();
                    put(one, "label", label);
                    put(one, "cookie_header", cookie);
                    applyProxyDefault(one, proxyIn, explicitProxy);
                    JSONObject pub = store.addAccount(one);
                    if (explicitProxy) {
                        store.markOverride(pub.optString("id"), true);
                    }
                    added.put(pub);
                    count++;
                } catch (Exception e) {
                    if (warn.length() > 0) warn.append("；");
                    warn.append(label.isEmpty() ? "一行" : label)
                            .append("：").append(e.getMessage());
                }
            }
            if (count == 0) {
                return err(400, warn.length() > 0
                        ? "批量导入失败：" + warn : "批量导入为空");
            }
            JSONObject o = new JSONObject();
            put(o, "accounts", added);
            put(o, "count", count);
            if (warn.length() > 0) put(o, "warning", warn.toString());
            return json(o);
        }
        JSONObject one = LocalStore.copy(body);
        applyProxyDefault(one, proxyIn, explicitProxy);
        JSONObject pub = store.addAccount(one);
        if (explicitProxy) store.markOverride(pub.optString("id"), true);
        JSONObject o = new JSONObject();
        JSONArray arr = new JSONArray();
        arr.put(pub);
        put(o, "accounts", arr);
        put(o, "count", 1);
        return json(o);
    }

    private void applyProxyDefault(JSONObject one, Object proxyIn,
                                   boolean explicitProxy) {
        if (explicitProxy) {
            put(one, "proxy", proxyIn);
        } else {
            String g = store.globalProxy();
            if (!g.isEmpty()) {
                JSONObject p = new JSONObject();
                put(p, "server", g);
                put(one, "proxy", p);  // 跟随全局，不记单独代理
            } else {
                one.remove("proxy");
            }
        }
    }

    private Response patchAccount(String aid, JSONObject body) {
        if (store.rawAccount(aid) == null) return err(404, "账号不存在");
        JSONObject patch = LocalStore.copy(body);
        boolean hasProxy = patch.has("proxy");
        if (hasProxy) {
            Object pv = patch.opt("proxy");
            String server = pv instanceof JSONObject
                    ? ((JSONObject) pv).optString("server", "").trim() : "";
            if (!server.isEmpty()) {
                // 校验格式，不通不保存的真连验证本地省略（验活确认）
                LocalStore.normalizeProxy(pv);
                store.markOverride(aid, true);
            } else {
                store.markOverride(aid, false);
                String g = store.globalProxy();
                if (g.isEmpty()) {
                    put(patch, "proxy", null);
                } else {
                    JSONObject p = new JSONObject();
                    put(p, "server", g);
                    put(patch, "proxy", p);
                }
            }
        }
        JSONObject r = store.updateAccount(aid, patch);
        if (hasProxy) {
            JSONObject cur = store.rawAccount(aid);
            String got = cur == null ? "" : LocalStore.proxyUrlOf(cur);
            JSONObject o = new JSONObject();
            put(o, "ok", true);
            put(o, "proxy_masked", LocalStore.maskProxy(got));
            String g = store.globalProxy();
            put(o, "proxy_source", !got.isEmpty()
                    && LocalStore.maskProxy(got)
                    .equals(LocalStore.maskProxy(g)) ? "global"
                    : (!got.isEmpty() ? "individual" : "none"));
            put(o, "account", r);
            return json(o);
        }
        return json(r);
    }

    // ------------------------------------------------------------ 聊天/画布
    private static JSONArray historyOf(JSONObject body) {
        JSONArray h = body.optJSONArray("history");
        return h == null ? new JSONArray() : h;
    }

    private Response groupChat(JSONObject body) {
        JSONArray members = body.optJSONArray("members");
        String message = body.optString("message", "");
        if (members == null || members.length() == 0) {
            return err(400, "至少选一个成员");
        }
        if (message.trim().isEmpty()) return err(400, "消息为空");
        final JSONArray history = historyOf(body);
        final List<JSONObject> memberList = new ArrayList<>();
        for (int i = 0; i < members.length(); i++) {
            JSONObject m = members.optJSONObject(i);
            if (m != null) memberList.add(m);
        }
        return json(engine.startGenJob("chat_group", () -> {
            JSONArray replies = new JSONArray();
            List<Thread> threads = new ArrayList<>();
            final JSONObject[] results = new JSONObject[memberList.size()];
            for (int i = 0; i < memberList.size(); i++) {
                final int idx = i;
                JSONObject m = memberList.get(i);
                Thread t = new Thread(() -> {
                    JSONObject o = new JSONObject();
                    put(o, "name", m.optString("name"));
                    try {
                        String system = "你是群成员「" + m.optString("name")
                                + "」。" + m.optString("role", "");
                        JSONObject r = engine.memberChat(
                                "chat-group:" + m.optString("name"),
                                system.trim(), history, message);
                        put(o, "reply", r.optString("reply", ""));
                    } catch (Exception e) {
                        put(o, "error", truncMsg(e));
                    }
                    results[idx] = o;
                });
                threads.add(t);
                t.start();
            }
            for (Thread t : threads) t.join();
            for (JSONObject r : results) if (r != null) replies.put(r);
            JSONObject out = new JSONObject();
            put(out, "replies", replies);
            return out;
        }));
    }

    private Response singleChat(JSONObject body) {
        JSONObject member = body.optJSONObject("member");
        String message = body.optString("message", "");
        if (message.trim().isEmpty()) return err(400, "消息为空");
        String name = member == null ? "助理" : member.optString("name", "助理");
        String role = member == null ? "" : member.optString("role", "");
        JSONArray history = historyOf(body);
        return json(engine.startGenJob("chat_single", () -> {
            String system = "你是群成员「" + name + "」。" + role;
            JSONObject r = engine.memberChat("chat-single:" + name,
                    system.trim(), history, message);
            JSONObject out = new JSONObject();
            put(out, "name", name);
            put(out, "reply", r.optString("reply", ""));
            if (r.optJSONArray("media") != null
                    && r.optJSONArray("media").length() > 0) {
                put(out, "media", r.optJSONArray("media"));
            }
            return out;
        }));
    }

    private static String truncMsg(Exception e) {
        String m = e.getMessage() == null ? e.toString() : e.getMessage();
        return m.length() > 300 ? m.substring(0, 300) : m;
    }

    private Response canvasMedia(String kind, JSONObject body) {
        String prompt = body.optString("prompt", "");
        if (prompt.trim().isEmpty()) return err(400, "提示词为空");
        String model = body.isNull("model") ? null
                : body.optString("model", null);
        if ("agnes-video-2.5-flash".equals(model)) {
            return err(400, "本地模式暂不支持 Agnes 通道，请把视频卡模型切回 "
                    + "muse-video，或连接服务器使用");
        }
        List<String> refs = new ArrayList<>();
        if ("video".equals(kind)) {
            String first = body.isNull("first_frame") ? ""
                    : body.optString("first_frame", "");
            if (!first.isEmpty()) refs.add(first);
        }
        JSONArray refsArr = body.optJSONArray("refs");
        if (refsArr != null) {
            for (int i = 0; i < refsArr.length(); i++) {
                String s = refsArr.optString(i, "");
                if (!s.isEmpty() && !refs.contains(s)) refs.add(s);
            }
        }
        String ratio = body.isNull("ratio") ? null
                : body.optString("ratio", null);
        Double dur = body.has("dur") && !body.isNull("dur")
                ? body.optDouble("dur") : null;
        String jobKind = "image".equals(kind) ? "canvas_image" : "canvas_video";
        return json(engine.startGenJob(jobKind, () -> engine.generateMedia(
                kind, prompt, refs, ratio, dur, "canvas-media", null)));
    }

    private Response genTask(String tid, boolean canvasStyle) {
        JSONObject view = engine.genJobView(tid);
        if (view != null) return json(view);
        if (canvasStyle) {
            JSONObject t = store.groupTask(tid);
            JSONObject o = new JSONObject();
            put(o, "id", tid);
            if (t != null) {
                put(o, "status", t.optString("status", "failed"));
                put(o, "result", t.optString("summary", ""));
            } else {
                put(o, "status", "failed");
                put(o, "error", "任务不存在（可能已过期清理）");
            }
            return json(o);
        }
        return err(404, "任务不存在（可能已过期清理）");
    }

    private JSONObject workflow() {
        JSONObject d = store.canvas();
        if (d != null) {
            JSONArray ws = d.optJSONArray("workspaces");
            if (ws != null && ws.length() > 0) return d;
            if (d.has("nodes")) {
                JSONObject o = new JSONObject();
                JSONArray arr = new JSONArray();
                JSONObject w = new JSONObject();
                put(w, "id", "ws1");
                put(w, "name", "工作区 1");
                put(w, "nodes", d.optJSONArray("nodes") == null
                        ? new JSONArray() : d.optJSONArray("nodes"));
                put(w, "edges", d.optJSONArray("edges") == null
                        ? new JSONArray() : d.optJSONArray("edges"));
                arr.put(w);
                put(o, "workspaces", arr);
                put(o, "active", "ws1");
                return o;
            }
        }
        JSONObject o = new JSONObject();
        put(o, "workspaces", new JSONArray());
        put(o, "active", "");
        return o;
    }

    // ------------------------------------------------------------ 设置
    private static final Map<String, String> SETTING_KEYS =
            new java.util.LinkedHashMap<>();
    private static final Map<String, String> SETTING_DEFAULTS = new HashMap<>();

    static {
        SETTING_KEYS.put("MUSE2API_CONCURRENCY", "并发数");
        SETTING_KEYS.put("MUSE2API_CHAT_TIMEOUT", "聊天超时(秒)");
        SETTING_KEYS.put("MUSE2API_IMAGE_TIMEOUT", "生图超时(秒)");
        SETTING_KEYS.put("MUSE2API_VIDEO_TIMEOUT", "生视频超时(秒)");
        SETTING_KEYS.put("MUSE2API_MEDIA_RETENTION_DAYS", "媒体保留天数(0永久)");
        SETTING_KEYS.put("CLEANUP_ENABLED", "旁聊清理开关(1/0)");
        SETTING_KEYS.put("CLEANUP_INTERVAL_HOURS", "清理间隔(小时)");
        SETTING_KEYS.put("AGNES_PUBLIC_BASE_URL", "Agnes 公网访问地址(拼参考图)");
        SETTING_DEFAULTS.put("MUSE2API_CONCURRENCY", "4");
        SETTING_DEFAULTS.put("MUSE2API_CHAT_TIMEOUT", "300");
        SETTING_DEFAULTS.put("MUSE2API_IMAGE_TIMEOUT", "300");
        SETTING_DEFAULTS.put("MUSE2API_VIDEO_TIMEOUT", "900");
        SETTING_DEFAULTS.put("MUSE2API_MEDIA_RETENTION_DAYS", "0");
        SETTING_DEFAULTS.put("CLEANUP_ENABLED", "0");
        SETTING_DEFAULTS.put("CLEANUP_INTERVAL_HOURS", "24");
        SETTING_DEFAULTS.put("AGNES_PUBLIC_BASE_URL", "");
    }

    private JSONObject settingsObj() {
        JSONObject saved = store.settingsMap();
        JSONArray arr = new JSONArray();
        for (Map.Entry<String, String> e : SETTING_KEYS.entrySet()) {
            JSONObject o = new JSONObject();
            put(o, "key", e.getKey());
            put(o, "label", e.getValue());
            String v = saved.optString(e.getKey(), "");
            put(o, "value", v.isEmpty()
                    ? SETTING_DEFAULTS.get(e.getKey()) : v);
            arr.put(o);
        }
        JSONObject agnes = new JSONObject();
        put(agnes, "configured",
                !saved.optString("AGNES_API_KEY", "").isEmpty());
        put(agnes, "model", "agnes-video-2.5-flash");
        JSONObject o = new JSONObject();
        put(o, "settings", arr);
        put(o, "queue", new JSONObject());
        put(o, "agnes", agnes);
        return o;
    }

    // ------------------------------------------------------------ 控制台
    private JSONObject channelStatus() {
        JSONObject o = new JSONObject();
        put(o, "default_channel", "protocol");
        JSONArray channels = new JSONArray();
        JSONObject c = new JSONObject();
        put(c, "id", "protocol");
        put(c, "name", "协议直连");
        put(c, "available", true);
        put(c, "note", "本地模式直连");
        channels.put(c);
        put(o, "channels", channels);
        JSONObject pinning = new JSONObject();
        put(pinning, "protocol", "按 account_id 真会话");
        put(o, "account_pinning", pinning);
        return o;
    }

    private JSONArray sortedEnriched(String sort) {
        JSONArray accts = store.enrichedAccounts();
        List<JSONObject> list = new ArrayList<>();
        for (int i = 0; i < accts.length(); i++) {
            JSONObject a = accts.optJSONObject(i);
            if (a != null) list.add(a);
        }
        if ("quota".equals(sort)) {
            Collections.sort(list, new Comparator<JSONObject>() {
                @Override
                public int compare(JSONObject x, JSONObject y) {
                    return Double.compare(y.optDouble("quota_score"),
                            x.optDouble("quota_score"));
                }
            });
        } else if ("label".equals(sort)) {
            Collections.sort(list, new Comparator<JSONObject>() {
                @Override
                public int compare(JSONObject x, JSONObject y) {
                    return x.optString("label")
                            .compareTo(y.optString("label"));
                }
            });
        }
        JSONArray out = new JSONArray();
        for (JSONObject a : list) out.put(a);
        return out;
    }

    /** 额度看板（照 console.quota_overview；本地用已知快照，未知不报错）。 */
    private JSONObject quotaOverview(JSONArray accts) {
        long now = LocalStore.nowSec();
        List<JSONObject> rows = new ArrayList<>();
        double totalExtra = 0;
        boolean hasExtra = false;
        List<Double> weeklyLeft = new ArrayList<>();
        JSONArray alerts = new JSONArray();
        int usable = 0;
        for (int i = 0; i < accts.length(); i++) {
            JSONObject a = accts.optJSONObject(i);
            if (a == null) continue;
            JSONObject q = a.optJSONObject("quota");
            Double extra = LocalStore.parseExtra(
                    q == null ? null : q.opt("extra_left"));
            if (extra != null) {
                totalExtra += extra;
                hasExtra = true;
            }
            Double pct = q != null && q.has("weekly_used_pct")
                    && !q.isNull("weekly_used_pct")
                    ? q.optDouble("weekly_used_pct") : null;
            Double left = pct == null ? null : Math.max(0, 100 - pct);
            if (left != null) weeklyLeft.add(left);
            if (a.optBoolean("ok", false) && a.optBoolean("enabled", true)) {
                usable++;
            }
            JSONObject row = new JSONObject();
            put(row, "id", a.optString("id"));
            put(row, "label", a.optString("label", a.optString("id")));
            put(row, "ok", a.has("ok") ? a.opt("ok") : null);
            put(row, "enabled", a.optBoolean("enabled", true));
            put(row, "plan", q == null ? "" : q.optString("plan", ""));
            put(row, "weekly_used_pct", pct);
            put(row, "weekly_left_pct", left);
            put(row, "weekly_reset",
                    q == null ? "" : q.optString("weekly_reset", ""));
            put(row, "extra_left",
                    q == null ? "" : q.optString("extra_left", ""));
            put(row, "extra_tokens", extra);
            put(row, "extra_expires",
                    q == null ? "" : q.optString("extra_expires", ""));
            put(row, "quota_checked_at",
                    q == null || !q.has("checked_at") ? null
                            : q.opt("checked_at"));
            put(row, "score", LocalStore.quotaScore(a));
            put(row, "proxy_source", a.optString("proxy_source", "none"));
            put(row, "proxy_masked", a.optString("proxy_masked", ""));
            rows.add(row);
            // 提醒（照 console._expiry_alerts 简化）
            String label = a.optString("label", a.optString("id"));
            if (pct != null && pct >= 85) {
                alerts.put(alert(a, label, "weekly_low",
                        "周额度已用 " + trimPct(pct) + "%，"
                                + (q == null ? ""
                                : q.optString("weekly_reset", "")) + " 重置"));
            }
            if (a.has("ok") && !a.isNull("ok") && !a.optBoolean("ok")) {
                String note = a.optString("note", "");
                alerts.put(alert(a, label, "account_bad",
                        "账号异常：" + (note.isEmpty() ? "验活未通过" : note)));
            }
        }
        Collections.sort(rows, new Comparator<JSONObject>() {
            @Override
            public int compare(JSONObject x, JSONObject y) {
                return Double.compare(y.optDouble("score"),
                        x.optDouble("score"));
            }
        });
        JSONArray rowsArr = new JSONArray();
        for (JSONObject r : rows) rowsArr.put(r);
        Double avg = null;
        if (!weeklyLeft.isEmpty()) {
            double sum = 0;
            for (double v : weeklyLeft) sum += v;
            avg = Math.round(sum / weeklyLeft.size() * 10) / 10.0;
        }
        JSONObject o = new JSONObject();
        put(o, "accounts", rowsArr);
        put(o, "total_accounts", accts.length());
        put(o, "usable_accounts", usable);
        put(o, "total_extra_tokens", hasExtra ? totalExtra : null);
        put(o, "avg_weekly_left_pct", avg);
        put(o, "best_account_id", !rows.isEmpty()
                && rows.get(0).optDouble("score") > -10000
                ? rows.get(0).optString("id") : null);
        put(o, "alerts", alerts);
        put(o, "generated_at", now);
        return o;
    }

    private static String trimPct(double pct) {
        return pct == Math.floor(pct) ? String.valueOf((long) pct)
                : String.valueOf(pct);
    }

    private static JSONObject alert(JSONObject a, String label, String kind,
                                    String text) {
        JSONObject o = new JSONObject();
        put(o, "account_id", a.optString("id"));
        put(o, "label", label);
        put(o, "kind", kind);
        put(o, "text", text);
        return o;
    }

    private Response consoleApi(String method, String path, String[] seg,
                                Map<String, String> params, JSONObject body) {
        if ("/api/console/channels".equals(path)) {
            return json(channelStatus());
        }
        if ("/api/console/accounts".equals(path) && "GET".equals(method)) {
            String sort = params.getOrDefault("sort", "quota");
            JSONObject o = new JSONObject();
            put(o, "accounts", sortedEnriched(sort));
            JSONObject st = store.consoleState();
            put(o, "active_account_id", st.has("active_account_id")
                    ? st.opt("active_account_id") : null);
            put(o, "channels", channelStatus());
            return json(o);
        }
        if ("/api/console/switch".equals(path) && "POST".equals(method)) {
            JSONArray accts = sortedEnriched("quota");
            String aid = body.isNull("account_id") ? null
                    : body.optString("account_id", null);
            if (body.optBoolean("smart", false) || aid == null
                    || aid.isEmpty()) {
                JSONObject best = null;
                for (int i = 0; i < accts.length(); i++) {
                    JSONObject a = accts.optJSONObject(i);
                    if (a != null && a.optBoolean("ok", false)
                            && a.optBoolean("enabled", true)) {
                        if (best == null || a.optDouble("quota_score")
                                > best.optDouble("quota_score")) {
                            best = a;
                        }
                    }
                }
                if (best == null) return err(400, "没有可用账号可切");
                aid = best.optString("id");
            }
            boolean exists = false;
            for (int i = 0; i < accts.length(); i++) {
                JSONObject a = accts.optJSONObject(i);
                if (a != null && aid.equals(a.optString("id"))) exists = true;
            }
            if (!exists) return err(404, "账号不存在");
            JSONObject st = new JSONObject();
            put(st, "active_account_id", aid);
            store.saveConsoleState(st);
            JSONObject o = new JSONObject();
            put(o, "ok", true);
            put(o, "active_account_id", aid);
            return json(o);
        }
        if ("/api/console/quota".equals(path) && "GET".equals(method)) {
            return json(quotaOverview(store.enrichedAccounts()));
        }
        if ("/api/console/quota/refresh".equals(path)
                && "POST".equals(method)) {
            // 本地暂无额度抓取：后台验活确认可用性，额度保留已知快照
            JSONArray started = new JSONArray();
            for (JSONObject raw : store.rawAccounts()) {
                String aid = raw.optString("id");
                engine.startAccountJob("quota", aid,
                        () -> engine.testAccount(aid));
                started.put(aid);
            }
            JSONObject o = new JSONObject();
            put(o, "ok", true);
            put(o, "started", started);
            put(o, "skipped_fresh", 0);
            put(o, "note", "本地模式后台验活中（额度为已知快照，暂不抓取新额度），"
                    + "查 /api/accounts/jobs，完成后重新拉看板");
            return json(o);
        }
        if ("/api/console/chat".equals(path) && "POST".equals(method)) {
            return consoleChat(body);
        }
        if (seg.length == 5 && "chat".equals(seg[3]) && "GET".equals(method)) {
            String aid = seg[4];
            JSONObject chat = store.privateChat(aid);
            JSONObject o = new JSONObject();
            put(o, "account_id", aid);
            put(o, "messages", chat.optJSONArray("messages") == null
                    ? new JSONArray() : chat.optJSONArray("messages"));
            if (chat.has("updated_at")) {
                put(o, "updated_at", chat.opt("updated_at"));
            }
            return json(o);
        }
        if (seg.length == 6 && "chat".equals(seg[3])
                && "clear".equals(seg[5]) && "POST".equals(method)) {
            store.clearPrivate(seg[4]);
            JSONObject o = new JSONObject();
            put(o, "ok", true);
            return json(o);
        }
        if ("/api/console/groups".equals(path)) {
            if ("GET".equals(method)) {
                JSONObject o = new JSONObject();
                put(o, "groups", store.groups());
                return json(o);
            }
            if ("POST".equals(method)) {
                JSONArray members = body.optJSONArray("members");
                if (members == null) return err(400, "成员格式不对");
                if (members.length() == 0) {
                    return err(400, "至少选一个成员账号");
                }
                String name = body.optString("name", "").trim();
                JSONObject g = new JSONObject();
                put(g, "id", UUID.randomUUID().toString().replace("-", "")
                        .substring(0, 12));
                put(g, "name", name.isEmpty() ? "未命名群" : name);
                put(g, "members", members);
                put(g, "history", new JSONArray());
                put(g, "created_at", LocalStore.nowSec());
                JSONArray groups = store.groups();
                groups.put(g);
                store.saveGroups(groups);
                return json(g);
            }
        }
        if (seg.length >= 5 && "groups".equals(seg[3])) {
            String gid = seg[4];
            if (seg.length == 5 && "PUT".equals(method)) {
                JSONArray groups = store.groups();
                for (int i = 0; i < groups.length(); i++) {
                    JSONObject g = groups.optJSONObject(i);
                    if (g != null && gid.equals(g.optString("id"))) {
                        if (!body.optString("name", "").trim().isEmpty()) {
                            put(g, "name", body.optString("name").trim());
                        }
                        if (body.has("members")) {
                            JSONArray members = body.optJSONArray("members");
                            if (members == null || members.length() == 0) {
                                return err(400, "至少留一个成员账号");
                            }
                            put(g, "members", members);
                        }
                        if (body.has("history")) {
                            JSONArray h = body.optJSONArray("history");
                            put(g, "history",
                                    h == null ? new JSONArray() : h);
                        }
                        store.saveGroups(groups);
                        return json(g);
                    }
                }
                return err(404, "群不存在");
            }
            if (seg.length == 5 && "DELETE".equals(method)) {
                JSONArray groups = store.groups();
                JSONArray kept = new JSONArray();
                boolean found = false;
                for (int i = 0; i < groups.length(); i++) {
                    JSONObject g = groups.optJSONObject(i);
                    if (g != null && gid.equals(g.optString("id"))) {
                        found = true;
                    } else if (g != null) {
                        kept.put(g);
                    }
                }
                if (!found) return err(404, "群不存在");
                store.saveGroups(kept);
                JSONObject o = new JSONObject();
                put(o, "ok", true);
                return json(o);
            }
            if (seg.length == 6 && "clear".equals(seg[5])
                    && "POST".equals(method)) {
                JSONArray groups = store.groups();
                boolean found = false;
                for (int i = 0; i < groups.length(); i++) {
                    JSONObject g = groups.optJSONObject(i);
                    if (g != null && gid.equals(g.optString("id"))) {
                        put(g, "history", new JSONArray());
                        found = true;
                    }
                }
                if (!found) return err(404, "群不存在");
                store.saveGroups(groups);
                JSONObject o = new JSONObject();
                put(o, "ok", true);
                put(o, "cleared_tasks", store.clearGroupTasksOf(gid));
                return json(o);
            }
            if (seg.length == 6 && "task".equals(seg[5])
                    && "POST".equals(method)) {
                JSONObject group = null;
                JSONArray groups = store.groups();
                for (int i = 0; i < groups.length(); i++) {
                    JSONObject g = groups.optJSONObject(i);
                    if (g != null && gid.equals(g.optString("id"))) group = g;
                }
                if (group == null) return err(404, "群不存在");
                String kind = "conclude".equals(body.optString("kind"))
                        ? "conclude" : "";
                String message = body.optString("message", "").trim();
                if ("conclude".equals(kind) && message.isEmpty()) {
                    message = "沉淀本轮结论";
                }
                if (message.isEmpty()) return err(400, "任务内容为空");
                String mode = body.optString("mode", "parallel");
                int relayLimit = Math.max(1,
                        Math.min(3, body.optInt("relay_limit", 2)));
                JSONObject task = engine.startGroupTask(group, message, mode,
                        relayLimit, kind,
                        body.optString("source_task_id", ""),
                        cleanAttachments(body));
                return json(task);
            }
        }
        if ("/api/console/tasks".equals(path) && "GET".equals(method)) {
            JSONArray arr = new JSONArray();
            for (JSONObject t : sortedGroupTasks()) arr.put(t);
            JSONObject o = new JSONObject();
            put(o, "tasks", arr);
            return json(o);
        }
        if (seg.length == 5 && "tasks".equals(seg[3])
                && "GET".equals(method)) {
            JSONObject t = store.groupTask(seg[4]);
            if (t == null) return err(404, "任务不存在");
            return json(t);
        }
        JSONObject o = new JSONObject();
        put(o, "ok", true);
        put(o, "note", "本地模式暂不支持该接口");
        return json(o);
    }

    private static List<String> cleanAttachments(JSONObject body) {
        List<String> out = new ArrayList<>();
        JSONArray atts = body.optJSONArray("attachments");
        if (atts != null) {
            for (int i = 0; i < atts.length() && out.size() < 4; i++) {
                String u = atts.optString(i, "");
                if (u.length() <= 3000000 && (u.startsWith("data:image/")
                        || u.startsWith("http") || u.startsWith("/media/"))) {
                    out.add(u);
                }
            }
        }
        return out;
    }

    private Response consoleChat(JSONObject body) {
        String aid = body.optString("account_id", "");
        JSONObject raw = store.rawAccount(aid);
        if (raw == null) return err(404, "账号不存在");
        String message = body.optString("message", "").trim();
        if (message.isEmpty()) return err(400, "消息为空");
        List<String> attachments = cleanAttachments(body);
        // 历史上下文（新会话回放用）：已存私聊记录
        JSONArray history = new JSONArray();
        JSONArray stored = store.privateChat(aid).optJSONArray("messages");
        if (stored != null) {
            for (int i = 0; i < stored.length(); i++) {
                JSONObject m = stored.optJSONObject(i);
                if (m == null) continue;
                String role = m.optString("role");
                if (("user".equals(role) || "assistant".equals(role))
                        && !m.has("error")) {
                    JSONObject h = new JSONObject();
                    put(h, "role", role);
                    put(h, "content", m.optString("content", ""));
                    history.put(h);
                }
            }
        }
        long nowMs = System.currentTimeMillis();
        JSONObject userMsg = new JSONObject();
        put(userMsg, "role", "user");
        put(userMsg, "content", message);
        put(userMsg, "at", nowMs);
        JSONArray media = new JSONArray();
        for (String u : attachments) {
            JSONObject m = new JSONObject();
            put(m, "kind", "image");
            put(m, "url", u);
            media.put(m);
        }
        put(userMsg, "media", media);
        JSONArray toAppend = new JSONArray();
        toAppend.put(userMsg);
        store.appendPrivate(aid, toAppend);

        return json(engine.startGenJob("console_chat", () -> {
            JSONObject r = engine.consoleReply(raw, "private", null, history,
                    message, attachments);
            JSONObject assistant = new JSONObject();
            put(assistant, "role", "assistant");
            put(assistant, "content", r.optString("reply", ""));
            put(assistant, "media", r.optJSONArray("media") == null
                    ? new JSONArray() : r.optJSONArray("media"));
            put(assistant, "at", System.currentTimeMillis());
            JSONArray arr = new JSONArray();
            arr.put(assistant);
            store.appendPrivate(aid, arr);
            JSONObject out = LocalStore.copy(r);
            put(out, "account_id", aid);
            return out;
        }));
    }
}
