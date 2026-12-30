package com.muse2api.accountlogin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Map;

/**
 * 与 exe 版（../account-login/main.cpp 的 syncToServer）完全一致的同步接口：
 * 1) GET  /admin/accounts            查账号池同 label，命中则覆盖不新增
 * 2) POST /admin/accounts/{id}/cookies  覆盖更新 cookie（保留代理等设置）
 *    POST /admin/accounts               新增（label + cookies + expires）
 * 3) PATCH /admin/accounts/{id}      绑代理 {"proxy":{"server":"..."}}
 * 鉴权 Authorization: Bearer <api_key>，config 字段 server/api_key/proxy 同 exe 版。
 *
 * 差异：安卓 CookieManager 只给 name=value，拿不到过期时间，expires 传空对象
 * （exe 版也只写 expires>0 的条目，服务端按无过期处理）。
 */
final class SyncClient {

    static final class Result {
        final int code;
        final String body;
        Result(int code, String body) { this.code = code; this.body = body; }
    }

    /** 服务地址归一：去空格、没写协议补 http://、去掉末尾斜杠（同 exe 版）。 */
    static String normalizeServer(String s) {
        if (s == null) return "";
        s = s.trim();
        if (!s.isEmpty() && !s.contains("://")) s = "http://" + s;
        while (s.length() > 8 && s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    static Result http(String server, String key, String method, String suffix, String body)
            throws Exception {
        // 同步直连服务器，不走每号代理（代理只给 WebView 登录 muse.ai 用，
        // 与 exe 版一致：代理绑到服务器账号后由服务端出网）
        HttpURLConnection conn = (HttpURLConnection) new URL(server + suffix)
                .openConnection(java.net.Proxy.NO_PROXY);
        conn.setRequestMethod(method); // 安卓 HttpURLConnection 支持 PATCH
        conn.setConnectTimeout(10_000);
        conn.setReadTimeout(30_000);
        conn.setRequestProperty("Authorization", "Bearer " + key);
        conn.setRequestProperty("Content-Type", "application/json");
        if (body != null && !body.isEmpty()) {
            conn.setDoOutput(true);
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
            }
        }
        int code = conn.getResponseCode();
        InputStream in = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
        StringBuilder sb = new StringBuilder();
        if (in != null) {
            try (BufferedReader br = new BufferedReader(
                    new InputStreamReader(in, StandardCharsets.UTF_8))) {
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
            }
        }
        conn.disconnect();
        return new Result(code, sb.toString());
    }

    /** 测试连接：GET /admin/accounts，返回给用户看的一句话。 */
    static String testConnection(String server, String key) {
        try {
            Result r = http(server, key, "GET", "/admin/accounts", null);
            if (r.code == 200) return "✓ 连接正常，API Key 有效，可以上号。";
            if (r.code == 401 || r.code == 403)
                return "✗ 服务器通了，但 API Key 不对（工作台管理密钥）。";
            return "✗ 服务器返回 HTTP " + r.code + "。";
        } catch (Exception e) {
            return "✗ 连不上服务器，检查服务地址、端口和网络（手机与服务器需同网段或公网可达）。";
        }
    }

    /** 查同 label 账号 id（覆盖用）；没有返回空串。响应可能是数组或 {accounts:[...]}。 */
    static String findAccountId(String server, String key, String label) throws Exception {
        Result r = http(server, key, "GET", "/admin/accounts", null);
        if (r.code != 200) return "";
        JSONArray arr = null;
        String body = r.body.trim();
        if (body.startsWith("[")) {
            arr = new JSONArray(body);
        } else if (body.startsWith("{")) {
            JSONObject obj = new JSONObject(body);
            arr = obj.optJSONArray("accounts");
            if (arr == null) arr = obj.optJSONArray("items");
            if (arr == null) arr = obj.optJSONArray("data");
        }
        if (arr == null) return "";
        for (int i = 0; i < arr.length(); i++) {
            JSONObject item = arr.optJSONObject(i);
            if (item != null && label.equals(item.optString("label"))) {
                String id = item.optString("id");
                if (!id.isEmpty()) return id;
            }
        }
        return "";
    }

    /**
     * 同步 cookie 到服务器账号池。成功返回说明（已覆盖更新/已新增，含代理绑定结果），
     * 失败抛异常，异常消息可直接展示（不含 cookie 值）。
     */
    static String syncToServer(String server, String key, String label,
                               Map<String, String> cookies, String proxy) throws Exception {
        JSONObject ck = new JSONObject();
        for (Map.Entry<String, String> e : cookies.entrySet()) ck.put(e.getKey(), e.getValue());
        JSONObject payload = new JSONObject();
        payload.put("cookies", ck);
        payload.put("expires", new JSONObject());

        String id = findAccountId(server, key, label);
        Result r;
        String note;
        if (!id.isEmpty()) {
            r = http(server, key, "POST", "/admin/accounts/" + id + "/cookies",
                    payload.toString());
            note = "已覆盖更新同标签账号";
        } else {
            payload.put("label", label);
            r = http(server, key, "POST", "/admin/accounts", payload.toString());
            note = "已新增账号";
        }
        if (r.code < 200 || r.code >= 300) {
            String resp = r.body.length() > 200 ? r.body.substring(0, 200) : r.body;
            throw new Exception("同步失败 HTTP " + r.code + "：" + resp);
        }
        if (proxy != null && !proxy.trim().isEmpty()) {
            String aid = !id.isEmpty() ? id : findAccountId(server, key, label);
            int pcode = 0;
            if (!aid.isEmpty()) {
                JSONObject p = new JSONObject();
                p.put("proxy", new JSONObject().put("server", proxy.trim()));
                pcode = http(server, key, "PATCH", "/admin/accounts/" + aid,
                        p.toString()).code;
            }
            note += (pcode >= 200 && pcode < 300) ? "，代理已绑定" : "，代理绑定失败";
        }
        return note;
    }
}
