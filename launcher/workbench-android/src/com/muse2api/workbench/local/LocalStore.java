package com.muse2api.workbench.local;

import android.content.Context;
import android.net.Uri;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.net.URI;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * 本地模式存储：账号池/画布/聊天/群/任务/设置/媒体全存 App 私有目录
 * （getFilesDir()/local），JSON 文件原子写。cookie 只落本机、不进日志、
 * 不出手机（导出接口是用户主动操作，形状与服务器版一致）。
 *
 * 账号字段兼容服务器版 shell/api/accounts.py：id/label/cookies dict/
 * cookies_exp/proxy{server,username,password}/enabled/note/ok/quota/
 * *_cooldown_until 等，未知字段原样保留，导入导出可与服务器版互通。
 * public 视图脱敏规则照 accounts.py public_account：无 cookies、
 * 代理密码只给 has_password、递归剔除 token/secret 类键。
 */
public final class LocalStore {
    private static LocalStore instance;

    public static synchronized LocalStore get(Context ctx) {
        if (instance == null) instance = new LocalStore(ctx.getApplicationContext());
        return instance;
    }

    static final Set<String> EPHEMERAL = new HashSet<>(Arrays.asList(
            "hatch_native_auth_csrf", "hatch_native_auth_state",
            "hatch_native_auth_temp", "hatch_native_auth_save_login",
            "hatch_native_auth_provider_sso",
            "hatch_native_auth_provider_disclosure",
            "hatch_native_auth_provider_completion",
            "oauth_csrf_token", "hatch_post_login_oauth_url"));
    private static final Set<String> SECRET_KEYS = new HashSet<>(Arrays.asList(
            "cookies", "cookie_header", "cookie", "password", "passwd",
            "auth_token", "notary_token", "token", "access_token",
            "refresh_token", "secret", "api_key", "authorization"));
    static final String ONE_TAP = "__Host-hatch_one_tap";
    static final String DEVICE = "hatch_native_auth_device";
    private static final long VML_TTL = 2L * 86400;

    private final File dir;
    public final File mediaDir;

    // 内存态（单例，全部 synchronized 访问；每次变更落盘）
    private JSONArray accounts;          // 原始账号（含 cookie）
    private JSONObject proxyState;       // {global, overrides[]}
    private JSONObject settings;         // {KEY: value}
    private JSONObject sessions;         // {accountId:scope: sessionId}
    private JSONObject chats;            // {accountId: {messages[], updated_at}}
    private JSONArray groups;
    private JSONObject consoleState;     // {active_account_id}
    private JSONObject ledger;
    private JSONObject canvas;           // 可为 null
    private JSONArray genJobs;
    private JSONArray groupTasks;

    private LocalStore(Context ctx) {
        dir = new File(ctx.getFilesDir(), "local");
        mediaDir = new File(dir, "media");
        //noinspection ResultOfMethodCallIgnored
        mediaDir.mkdirs();
        accounts = readObj("accounts.json", new JSONObject())
                .optJSONArray("accounts");
        if (accounts == null) accounts = new JSONArray();
        proxyState = readObj("proxy.json", new JSONObject());
        settings = readObj("settings.json", new JSONObject());
        sessions = readObj("sessions.json", new JSONObject());
        chats = readObj("chats.json", new JSONObject()).optJSONObject("accounts");
        if (chats == null) chats = new JSONObject();
        groups = readObj("groups.json", new JSONObject()).optJSONArray("groups");
        if (groups == null) groups = new JSONArray();
        consoleState = readObj("console.json", new JSONObject());
        ledger = readObj("ledger.json", new JSONObject());
        JSONObject c = readObj("canvas.json", null);
        canvas = (c != null && c.length() > 0) ? c : null;
        genJobs = readObj("gen_jobs.json", new JSONObject()).optJSONArray("tasks");
        if (genJobs == null) genJobs = new JSONArray();
        groupTasks = readObj("group_tasks.json", new JSONObject())
                .optJSONArray("tasks");
        if (groupTasks == null) groupTasks = new JSONArray();
        // 重启时还在跑的任务标记中断，不假装完成（照服务器版）
        boolean dirty = false;
        for (int i = 0; i < genJobs.length(); i++) {
            JSONObject t = genJobs.optJSONObject(i);
            if (t != null && "running".equals(t.optString("status"))) {
                put(t, "status", "failed");
                put(t, "error", "App 重启，生成中断，请重试");
                put(t, "finished_at", nowSec());
                dirty = true;
            }
        }
        if (dirty) saveGenJobs();
        dirty = false;
        for (int i = 0; i < groupTasks.length(); i++) {
            JSONObject t = groupTasks.optJSONObject(i);
            if (t != null && "running".equals(t.optString("status"))) {
                put(t, "status", "failed");
                put(t, "summary", "App 重启，任务中断");
                dirty = true;
            }
        }
        if (dirty) saveGroupTasks();
    }

    // ------------------------------------------------------------ 基础 IO
    public static long nowSec() {
        return System.currentTimeMillis() / 1000;
    }

    static void put(JSONObject o, String k, Object v) {
        try {
            o.put(k, v == null ? JSONObject.NULL : v);
        } catch (JSONException ignored) {
        }
    }

    static JSONObject copy(JSONObject o) {
        if (o == null) return new JSONObject();
        try {
            return new JSONObject(o.toString());
        } catch (JSONException e) {
            return new JSONObject();
        }
    }

    static JSONArray copyArr(JSONArray a) {
        if (a == null) return new JSONArray();
        try {
            return new JSONArray(a.toString());
        } catch (JSONException e) {
            return new JSONArray();
        }
    }

    private JSONObject readObj(String name, JSONObject dflt) {
        File f = new File(dir, name);
        if (!f.isFile()) return dflt;
        try {
            byte[] buf = new byte[(int) Math.min(f.length(), 64L * 1024 * 1024)];
            int n = 0;
            try (FileInputStream in = new FileInputStream(f)) {
                int r;
                while (n < buf.length && (r = in.read(buf, n, buf.length - n)) > 0) {
                    n += r;
                }
            }
            Object v = new org.json.JSONTokener(
                    new String(buf, 0, n, "UTF-8")).nextValue();
            if (v instanceof JSONObject) return (JSONObject) v;
            if (v instanceof JSONArray) {  // 兼容服务器版顶层 list 账号文件
                JSONObject o = new JSONObject();
                put(o, "accounts", v);
                return o;
            }
        } catch (Exception ignored) {
            // 文件损坏不覆盖原文件，内存用默认（与服务器版同策略的方向）
        }
        return dflt;
    }

    private void writeObj(String name, JSONObject o) {
        try {
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
            File tmp = new File(dir, name + ".tmp");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(o.toString().getBytes("UTF-8"));
                out.getFD().sync();
            }
            //noinspection ResultOfMethodCallIgnored
            tmp.setReadable(true, true);
            //noinspection ResultOfMethodCallIgnored
            tmp.setWritable(true, true);
            File dst = new File(dir, name);
            if (!tmp.renameTo(dst)) {
                // 个别文件系统 rename 覆盖失败：删后重试
                //noinspection ResultOfMethodCallIgnored
                dst.delete();
                //noinspection ResultOfMethodCallIgnored
                tmp.renameTo(dst);
            }
        } catch (IOException ignored) {
            // 落盘失败不拖垮请求；内存态仍在
        }
    }

    private synchronized void saveAccounts() {
        JSONObject o = new JSONObject();
        put(o, "accounts", accounts);
        writeObj("accounts.json", o);
    }

    private synchronized void saveProxy() {
        writeObj("proxy.json", proxyState);
    }

    // ------------------------------------------------------------ cookie / 代理工具
    public static Map<String, String> parseCookieHeader(String text) {
        Map<String, String> out = new LinkedHashMap<>();
        if (text == null) return out;
        for (String part : text.split(";")) {
            int eq = part.indexOf('=');
            if (eq > 0) {
                String k = part.substring(0, eq).trim();
                if (!k.isEmpty()) out.put(k, part.substring(eq + 1).trim());
            }
        }
        return out;
    }

    /** 清洗 cookie dict：剔除登录握手瞬时 cookie 与空值（照 accounts.py）。 */
    static JSONObject cleanCookies(JSONObject cookies) {
        JSONObject out = new JSONObject();
        if (cookies == null) return out;
        Iterator<String> it = cookies.keys();
        while (it.hasNext()) {
            String k = it.next();
            String v = cookies.optString(k, "");
            if (!v.isEmpty() && !EPHEMERAL.contains(k)) put(out, k, v);
        }
        return out;
    }

    static JSONObject cleanCookiesExp(JSONObject exp) {
        JSONObject out = new JSONObject();
        if (exp == null) return out;
        Iterator<String> it = exp.keys();
        while (it.hasNext()) {
            String k = it.next();
            long v = exp.optLong(k, 0);
            if (v > 0 && !EPHEMERAL.contains(k)) put(out, k, v);
        }
        return out;
    }

    public static String cookieHeaderOf(JSONObject account) {
        JSONObject cookies = account == null ? null
                : account.optJSONObject("cookies");
        if (cookies != null && cookies.length() > 0) {
            StringBuilder sb = new StringBuilder();
            Iterator<String> it = cookies.keys();
            while (it.hasNext()) {
                String k = it.next();
                String v = cookies.optString(k, "");
                if (v.isEmpty()) continue;
                if (sb.length() > 0) sb.append("; ");
                sb.append(k).append('=').append(v);
            }
            return sb.toString();
        }
        return account == null ? "" : account.optString("cookie_header", "");
    }

    /**
     * 归一代理为 {server, username, password} 或 null（照 accounts.py
     * normalize_proxy）。接受 null/""、完整 URL 字符串、{server,...}。
     * 格式不对抛 IllegalArgumentException（消息不含凭据）。
     */
    public static JSONObject normalizeProxy(Object value) {
        if (value == null || value == JSONObject.NULL) return null;
        String server;
        String username = "";
        String password = "";
        if (value instanceof String) {
            server = ((String) value).trim();
            if (server.isEmpty()) return null;
        } else if (value instanceof JSONObject) {
            JSONObject o = (JSONObject) value;
            server = o.optString("server", "").trim();
            if (server.isEmpty()) return null;
            username = o.optString("username", "");
            password = o.optString("password", "");
        } else {
            throw new IllegalArgumentException(
                    "代理格式不对，应为 socks5h://用户:密码@主机:端口");
        }
        try {
            URI x = new URI(server);
            String scheme = x.getScheme() == null ? ""
                    : x.getScheme().toLowerCase();
            if (!Arrays.asList("http", "https", "socks5", "socks5h")
                    .contains(scheme) || x.getHost() == null
                    || (x.getPath() != null && !x.getPath().isEmpty()
                    && !"/".equals(x.getPath()))
                    || x.getQuery() != null || x.getFragment() != null
                    || server.matches(".*\\s.*")) {
                throw new IllegalArgumentException("bad proxy");
            }
            int port = x.getPort() > 0 ? x.getPort()
                    : (scheme.startsWith("socks") ? 1080
                    : "https".equals(scheme) ? 443 : 80);
            if (port < 1 || port > 65535) {
                throw new IllegalArgumentException("bad proxy");
            }
            if (x.getRawUserInfo() != null) {  // URL 里粘的凭据优先
                String ui = x.getRawUserInfo();
                int colon = ui.indexOf(':');
                if (colon >= 0) {
                    username = Uri.decode(ui.substring(0, colon));
                    password = Uri.decode(ui.substring(colon + 1));
                } else {
                    username = Uri.decode(ui);
                    password = "";
                }
            }
            String host = x.getHost();
            if (host.contains(":") && !host.startsWith("[")) {
                host = "[" + host + "]";
            }
            JSONObject out = new JSONObject();
            put(out, "server", scheme + "://" + host + ":" + port);
            put(out, "username", username);
            put(out, "password", password);
            return out;
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException(
                    "代理地址格式不对，应为 socks5h://用户:密码@主机:端口");
        } catch (Exception e) {
            throw new IllegalArgumentException(
                    "代理地址格式不对，应为 socks5h://用户:密码@主机:端口");
        }
    }

    /** 含凭据的完整代理 URL（仅内部传给协议层，勿返回前端/写日志）。 */
    public static String proxyUrlOf(Object accountOrProxy) {
        Object pr = accountOrProxy;
        if (pr instanceof JSONObject
                && ((JSONObject) pr).has("proxy")) {
            pr = ((JSONObject) pr).opt("proxy");
        }
        if (pr == null || pr == JSONObject.NULL) return "";
        if (pr instanceof String) return ((String) pr).trim();
        if (!(pr instanceof JSONObject)) return "";
        JSONObject o = (JSONObject) pr;
        String server = o.optString("server", "").trim();
        if (server.isEmpty()) return "";
        String user = o.optString("username", "");
        String pw = o.optString("password", "");
        if (!user.isEmpty() && !server.contains("@")) {
            try {
                URI x = new URI(server.contains("://")
                        ? server : "socks5h://" + server);
                String host = x.getHost() == null ? "" : x.getHost();
                if (host.contains(":") && !host.startsWith("[")) {
                    host = "[" + host + "]";
                }
                return x.getScheme() + "://" + Uri.encode(user) + ":"
                        + Uri.encode(pw) + "@" + host
                        + (x.getPort() > 0 ? ":" + x.getPort() : "");
            } catch (Exception e) {
                return server;
            }
        }
        return server;
    }

    public static String maskProxy(String url) {
        if (url == null || url.isEmpty()) return "";
        try {
            URI x = new URI(url);
            if (x.getHost() == null) return "***";
            String cred = "";
            if (x.getRawUserInfo() != null) {
                String ui = x.getRawUserInfo();
                int colon = ui.indexOf(':');
                cred = Uri.decode(colon >= 0 ? ui.substring(0, colon) : ui)
                        + ":***@";
            }
            return x.getScheme() + "://" + cred + x.getHost()
                    + (x.getPort() > 0 ? ":" + x.getPort() : "");
        } catch (Exception e) {
            return "***";
        }
    }

    private static JSONObject publicProxy(Object proxy) {
        try {
            JSONObject pr = normalizeProxy(proxy);
            if (pr == null) return null;
            JSONObject out = new JSONObject();
            put(out, "server", pr.optString("server"));
            put(out, "username", pr.optString("username"));
            put(out, "has_password", !pr.optString("password").isEmpty());
            return out;
        } catch (IllegalArgumentException e) {
            JSONObject out = new JSONObject();
            put(out, "server", "***");
            put(out, "username", "");
            put(out, "has_password", false);
            return out;
        }
    }

    private static Object scrub(Object obj) {
        if (obj instanceof JSONObject) {
            JSONObject in = (JSONObject) obj;
            JSONObject out = new JSONObject();
            Iterator<String> it = in.keys();
            while (it.hasNext()) {
                String k = it.next();
                if (!SECRET_KEYS.contains(k.toLowerCase())) {
                    put(out, k, scrub(in.opt(k)));
                }
            }
            return out;
        }
        if (obj instanceof JSONArray) {
            JSONArray in = (JSONArray) obj;
            JSONArray out = new JSONArray();
            for (int i = 0; i < in.length(); i++) out.put(scrub(in.opt(i)));
            return out;
        }
        return obj;
    }

    private static Long accountExpiry(JSONObject ce, Long baseTs) {
        Long exp = null;
        long vml = ce == null ? 0 : ce.optLong("hatch_vml", 0);
        long sess = ce == null ? 0 : ce.optLong("hatch_sess", 0);
        if (vml > 0) exp = vml;
        else if (baseTs != null && baseTs > 0) exp = baseTs + VML_TTL;
        else if (ce != null) {
            Iterator<String> it = ce.keys();
            while (it.hasNext()) {
                long v = ce.optLong(it.next(), 0);
                if (v > 0 && (exp == null || v < exp)) exp = v;
            }
        }
        if (sess > 0) exp = exp == null ? sess : Math.min(exp, sess);
        return exp;
    }

    private static boolean oneTapDue(JSONObject cookies, JSONObject ce, long now) {
        if (cookies == null || cookies.optString(ONE_TAP).isEmpty()) return false;
        long ot = ce == null ? 0 : ce.optLong(ONE_TAP, 0);
        if (ot > 0 && ot <= now) return false;
        if (cookies.optString("hatch_sess").isEmpty()) return true;
        String[] names = {"hatch_sess", DEVICE, ONE_TAP};
        long[] thresholds = {15L * 86400, 15L * 86400, 30L * 86400};
        for (int i = 0; i < names.length; i++) {
            long v = ce == null ? 0 : ce.optLong(names[i], 0);
            if (v > 0 && v - now < thresholds[i]) return true;
        }
        return false;
    }

    /** 脱敏视图（照 accounts.py public_account）。 */
    public JSONObject publicAccount(JSONObject account) {
        long now = nowSec();
        JSONObject raw = copy(account);
        raw.remove("proxy");
        JSONObject item = (JSONObject) scrub(raw);
        JSONObject cookies = account.optJSONObject("cookies");
        JSONObject ce = account.optJSONObject("cookies_exp");
        JSONObject pp = publicProxy(account.opt("proxy"));
        put(item, "proxy", pp);
        put(item, "proxy_masked", maskProxy(proxyUrlOf(account)));
        put(item, "cookie_count", cookies == null ? 0 : cookies.length());
        put(item, "essential_ok",
                cookies != null && !cookies.optString("hatch_sess").isEmpty());
        if (ce != null && (ce.optLong("hatch_vml") > 0
                || ce.optLong("hatch_sess") > 0)) {
            long anchor = account.optLong("expiry_anchor", 0);
            if (anchor <= 0) anchor = account.optLong("created_at", 0);
            Long exp = accountExpiry(ce, anchor > 0 ? anchor : null);
            put(item, "expires_at", exp);
        }
        String[][] fields = {{"vml_expires_at", "hatch_vml"},
                {"sess_expires_at", "hatch_sess"},
                {"onetap_expires_at", ONE_TAP},
                {"device_expires_at", DEVICE}};
        for (String[] f : fields) {
            long v = ce == null ? 0 : ce.optLong(f[1], 0);
            put(item, f[0], v > 0 ? v : null);
        }
        put(item, "expires_estimated",
                ce == null || ce.optLong("hatch_vml") <= 0);
        put(item, "one_tap_ready", cookies != null
                && !cookies.optString(ONE_TAP).isEmpty()
                && (ce == null || ce.optLong(ONE_TAP) <= 0
                || ce.optLong(ONE_TAP) > now));
        put(item, "one_tap_due", oneTapDue(cookies, ce, now));
        long until = account.optLong("video_cooldown_until", 0);
        put(item, "video_cooldown_until", until > now ? until : null);
        put(item, "video_cooldown_left", Math.max(0, until - now));
        if (until <= now) {
            put(item, "video_cooldown_reason", "");
            put(item, "video_cooldown_kind", "");
        }
        for (String f : new String[]{"image_cooldown_until",
                "quota_cooldown_until"}) {
            long u = account.optLong(f, 0);
            put(item, f, u > now ? u : null);
        }
        return item;
    }

    /** public 视图 + proxy_source/proxy_masked/quota_score（照 main.py 富化）。 */
    public synchronized JSONObject enrichedAccount(JSONObject raw) {
        JSONObject a = publicAccount(raw);
        String server = proxyUrlOf(raw);
        String g = globalProxy();
        boolean override = overrides().contains(raw.optString("id"));
        put(a, "proxy_masked", server.isEmpty() ? "" : maskProxy(server));
        String source;
        if (override && !server.isEmpty()) source = "individual";
        else if (!g.isEmpty() && (server.isEmpty() || server.equals(g))) {
            source = "global";
        } else if (!server.isEmpty()) source = "individual";
        else source = "none";
        put(a, "proxy_source", source);
        put(a, "quota_score", quotaScore(a));
        return a;
    }

    /** 额度分（照 console.py quota_score）。 */
    public static double quotaScore(JSONObject a) {
        JSONObject q = a.optJSONObject("quota");
        double score = 0;
        if (q != null && q.has("weekly_used_pct")
                && !q.isNull("weekly_used_pct")) {
            score += Math.max(0, 100 - q.optDouble("weekly_used_pct", 100));
        }
        Double extra = parseExtra(q == null ? null : q.opt("extra_left"));
        if (extra != null && extra != 0) {
            score += Math.log10(extra + 1) * 20;
        }
        if (a.has("ok") && !a.isNull("ok") && !a.optBoolean("ok", true)) {
            score -= 10000;
        }
        if (a.has("enabled") && !a.optBoolean("enabled", true)) score -= 10000;
        return Math.round(score * 100) / 100.0;
    }

    public static Double parseExtra(Object v) {
        if (v == null || v == JSONObject.NULL) return null;
        if (v instanceof Number) return ((Number) v).doubleValue();
        String s = String.valueOf(v).replace(",", "");
        java.util.regex.Matcher m = java.util.regex.Pattern
                .compile("([\\d.]+)\\s*([KMBT])?", java.util.regex.Pattern.CASE_INSENSITIVE)
                .matcher(s);
        if (!m.find()) return null;
        try {
            double n = Double.parseDouble(m.group(1));
            String suf = m.group(2) == null ? "" : m.group(2).toUpperCase();
            double mult = "K".equals(suf) ? 1e3 : "M".equals(suf) ? 1e6
                    : "B".equals(suf) ? 1e9 : "T".equals(suf) ? 1e12 : 1;
            return n * mult;
        } catch (NumberFormatException e) {
            return null;
        }
    }

    // ------------------------------------------------------------ 账号池
    public synchronized List<JSONObject> rawAccounts() {
        List<JSONObject> out = new ArrayList<>();
        for (int i = 0; i < accounts.length(); i++) {
            JSONObject a = accounts.optJSONObject(i);
            if (a != null) out.add(copy(a));
        }
        return out;
    }

    public synchronized JSONObject rawAccount(String id) {
        for (int i = 0; i < accounts.length(); i++) {
            JSONObject a = accounts.optJSONObject(i);
            if (a != null && id != null && id.equals(a.optString("id"))) {
                return copy(a);
            }
        }
        return null;
    }

    private JSONObject findRaw(String id) {  // 调用方须持锁，返回活引用
        for (int i = 0; i < accounts.length(); i++) {
            JSONObject a = accounts.optJSONObject(i);
            if (a != null && id != null && id.equals(a.optString("id"))) {
                return a;
            }
        }
        return null;
    }

    public synchronized JSONArray enrichedAccounts() {
        JSONArray out = new JSONArray();
        for (JSONObject raw : rawAccounts()) out.put(enrichedAccount(raw));
        return out;
    }

    private JSONObject newAccount(JSONObject body, Set<String> taken) {
        JSONObject cookies = body.optJSONObject("cookies");
        if ((cookies == null || cookies.length() == 0)
                && !body.optString("cookie_header").isEmpty()) {
            cookies = new JSONObject();
            for (Map.Entry<String, String> e
                    : parseCookieHeader(body.optString("cookie_header"))
                    .entrySet()) {
                put(cookies, e.getKey(), e.getValue());
            }
        }
        JSONObject expIn = body.optJSONObject("cookies_exp");
        if (expIn == null) expIn = body.optJSONObject("expires");
        cookies = cleanCookies(cookies);
        JSONObject cookiesExp = cleanCookiesExp(expIn);
        if (cookies.length() == 0) {
            throw new IllegalArgumentException("未解析到 cookie");
        }
        long now = nowSec();
        String aid = body.optString("id", "");
        if (aid.isEmpty() || taken.contains(aid)) {
            do {
                aid = UUID.randomUUID().toString().replace("-", "")
                        .substring(0, 12);
            } while (taken.contains(aid));
        }
        JSONObject acc = copy(body);  // 未知字段保留（导入恢复用）
        acc.remove("cookie_header");
        acc.remove("expires");
        put(acc, "id", aid);
        String label = body.optString("label", "");
        put(acc, "label", label.isEmpty() ? aid : label);
        put(acc, "cookies", cookies);
        put(acc, "cookies_exp", cookiesExp);
        Long exp = accountExpiry(cookiesExp, now);
        put(acc, "expires_at", exp);
        if (!body.has("expiry_anchor")) put(acc, "expiry_anchor", null);
        put(acc, "enabled", body.optBoolean("enabled", true));
        long created = body.optLong("created_at", 0);
        put(acc, "created_at", created > 0 ? created : now);
        if (!body.has("last_used")) put(acc, "last_used", null);
        if (!body.has("last_keepalive")) put(acc, "last_keepalive", null);
        put(acc, "use_count", body.optInt("use_count", 0));
        if (!body.has("ok")) put(acc, "ok", null);
        put(acc, "note", body.optString("note", ""));
        if (!body.has("synced_at")) put(acc, "synced_at", null);
        if (body.has("proxy")) put(acc, "proxy", normalizeProxy(body.opt("proxy")));
        return acc;
    }

    /** 新增账号，返回 public 视图。 */
    public synchronized JSONObject addAccount(JSONObject body) {
        Set<String> taken = new HashSet<>();
        for (int i = 0; i < accounts.length(); i++) {
            JSONObject a = accounts.optJSONObject(i);
            if (a != null) taken.add(a.optString("id"));
        }
        JSONObject acc = newAccount(body == null ? new JSONObject() : body, taken);
        accounts.put(acc);
        saveAccounts();
        return publicAccount(acc);
    }

    /**
     * 登录上号入池：同 hatch_sess 或同标签更新现有（换 cookie），否则新增。
     * 返回 {account: public, updated: bool}。
     */
    public synchronized JSONObject upsertByLogin(String label,
                                                 Map<String, String> cookies,
                                                 String proxyUrl) {
        JSONObject ck = new JSONObject();
        for (Map.Entry<String, String> e : cookies.entrySet()) {
            put(ck, e.getKey(), e.getValue());
        }
        ck = cleanCookies(ck);
        if (ck.length() == 0 || ck.optString("hatch_sess").isEmpty()) {
            throw new IllegalArgumentException("未读到登录 cookie（hatch_sess）");
        }
        String sess = ck.optString("hatch_sess");
        JSONObject target = null;
        for (int i = 0; i < accounts.length() && target == null; i++) {
            JSONObject a = accounts.optJSONObject(i);
            JSONObject ac = a == null ? null : a.optJSONObject("cookies");
            if (ac != null && sess.equals(ac.optString("hatch_sess"))) target = a;
        }
        if (target == null && label != null && !label.trim().isEmpty()) {
            for (int i = 0; i < accounts.length() && target == null; i++) {
                JSONObject a = accounts.optJSONObject(i);
                if (a != null && label.trim().equalsIgnoreCase(
                        a.optString("label"))) {
                    target = a;
                }
            }
        }
        JSONObject out = new JSONObject();
        if (target != null) {
            put(target, "cookies", ck);
            put(target, "expiry_anchor", nowSec());
            put(target, "ok", null);
            put(target, "note", "已更新 cookie");
            if (proxyUrl != null && !proxyUrl.trim().isEmpty()) {
                put(target, "proxy", normalizeProxy(proxyUrl.trim()));
                markOverrideLocked(target.optString("id"), true);
            }
            saveAccounts();
            put(out, "account", publicAccount(target));
            put(out, "updated", true);
            return out;
        }
        JSONObject body = new JSONObject();
        put(body, "label", label == null || label.trim().isEmpty()
                ? "muse-" + (accounts.length() + 1) : label.trim());
        put(body, "cookies", ck);
        boolean explicit = proxyUrl != null && !proxyUrl.trim().isEmpty();
        if (explicit) {
            put(body, "proxy", normalizeProxy(proxyUrl.trim()));
        } else if (!globalProxy().isEmpty()) {
            JSONObject p = new JSONObject();
            put(p, "server", globalProxy());
            put(body, "proxy", p);
        }
        JSONObject pub = addAccount(body);
        if (explicit) markOverride(pub.optString("id"), true);
        put(out, "account", pub);
        put(out, "updated", false);
        return out;
    }

    /** 改账号（照 accounts.py update_account）。返回 public 视图。 */
    public synchronized JSONObject updateAccount(String aid, JSONObject patchIn) {
        JSONObject acc = findRaw(aid);
        if (acc == null) throw new IllegalArgumentException("账号不存在");
        JSONObject patch = copy(patchIn == null ? new JSONObject() : patchIn);
        if (patch.has("id") && !aid.equals(patch.optString("id"))) {
            throw new IllegalArgumentException("账号 id 不可修改");
        }
        patch.remove("id");
        long now = nowSec();
        if (patch.has("cookies") || patch.has("cookie_header")) {
            JSONObject cookies = patch.optJSONObject("cookies");
            if ((cookies == null || cookies.length() == 0)
                    && !patch.optString("cookie_header").isEmpty()) {
                cookies = new JSONObject();
                for (Map.Entry<String, String> e
                        : parseCookieHeader(patch.optString("cookie_header"))
                        .entrySet()) {
                    put(cookies, e.getKey(), e.getValue());
                }
            }
            patch.remove("cookies");
            patch.remove("cookie_header");
            JSONObject expIn = patch.optJSONObject("cookies_exp");
            if (expIn == null) expIn = patch.optJSONObject("expires");
            patch.remove("cookies_exp");
            patch.remove("expires");
            cookies = cleanCookies(cookies);
            JSONObject cookiesExp = cleanCookiesExp(expIn != null ? expIn
                    : acc.optJSONObject("cookies_exp"));
            if (cookies.length() == 0) {
                throw new IllegalArgumentException("未解析到 cookie");
            }
            put(acc, "cookies", cookies);
            put(acc, "cookies_exp", cookiesExp);
            put(acc, "expiry_anchor", now);
            put(acc, "expires_at", accountExpiry(cookiesExp, now));
        } else if (patch.has("cookies_exp") || patch.has("expires")) {
            JSONObject expIn = patch.optJSONObject("cookies_exp");
            if (expIn == null) expIn = patch.optJSONObject("expires");
            patch.remove("cookies_exp");
            patch.remove("expires");
            JSONObject cookiesExp = cleanCookiesExp(expIn);
            put(acc, "cookies_exp", cookiesExp);
            long anchor = acc.optLong("expiry_anchor", 0);
            if (anchor <= 0) anchor = acc.optLong("created_at", 0);
            put(acc, "expires_at",
                    accountExpiry(cookiesExp, anchor > 0 ? anchor : null));
        }
        if (patch.has("proxy")) {
            JSONObject newProxy = normalizeProxy(patch.opt("proxy"));
            patch.remove("proxy");
            JSONObject oldProxy;
            try {
                oldProxy = normalizeProxy(acc.opt("proxy"));
            } catch (IllegalArgumentException e) {
                oldProxy = null;
            }
            boolean changed = (newProxy == null) != (oldProxy == null)
                    || (newProxy != null && !newProxy.toString()
                    .equals(oldProxy.toString()));
            put(acc, "proxy", newProxy);
            if (changed) {
                put(acc, "ok", null);
                put(acc, "checked_at", 0);
                put(acc, "proxy_status", new JSONObject());
                put(acc, "synced_at", 0);
                put(acc, "note", "代理已修改，请重新测试");
            }
        }
        if (patch.has("label")) {
            String l = patch.optString("label", "");
            put(patch, "label", l.isEmpty()
                    ? (acc.optString("label").isEmpty() ? aid
                    : acc.optString("label")) : l);
        }
        if (patch.has("enabled")) {
            put(patch, "enabled", patch.optBoolean("enabled", true));
        }
        Iterator<String> it = patch.keys();
        while (it.hasNext()) {
            String k = it.next();
            Object v = patch.opt(k);
            if (v != null && v != JSONObject.NULL || "ok".equals(k)) {
                put(acc, k, v);
            }
        }
        saveAccounts();
        return publicAccount(acc);
    }

    public synchronized boolean deleteAccount(String aid) {
        JSONArray kept = new JSONArray();
        boolean removed = false;
        for (int i = 0; i < accounts.length(); i++) {
            JSONObject a = accounts.optJSONObject(i);
            if (a != null && aid != null && aid.equals(a.optString("id"))) {
                removed = true;
            } else if (a != null) {
                kept.put(a);
            }
        }
        if (removed) {
            accounts = kept;
            saveAccounts();
            markOverrideLocked(aid, false);
            saveProxy();
        }
        return removed;
    }

    public synchronized JSONObject clearCooldown(String aid) {
        JSONObject patch = new JSONObject();
        put(patch, "video_cooldown_until", 0);
        put(patch, "video_cooldown_reason", "");
        put(patch, "video_cooldown_kind", "");
        put(patch, "video_quota_streak", 0);
        put(patch, "image_cooldown_until", 0);
        put(patch, "image_cooldown_reason", "");
        put(patch, "quota_cooldown_until", 0);
        put(patch, "quota_cooldown_reason", "");
        put(patch, "quota_streak", 0);
        put(patch, "video_cooldown_cleared_at", nowSec());
        return updateAccount(aid, patch);
    }

    /** 导出（含 cookie/代理明文，调用方已确认是用户主动操作）。 */
    public synchronized JSONObject exportAccounts() {
        JSONObject out = new JSONObject();
        put(out, "app", "muse2api-integrator");
        put(out, "version", 1);
        put(out, "exported_at", nowSec());
        put(out, "accounts", copyArr(accounts));
        return out;
    }

    /** 合并导入：同 id / 同 hatch_sess / 同标签更新，否则新增。 */
    public synchronized JSONObject importAccounts(JSONArray incoming) {
        if (incoming == null || incoming.length() == 0) {
            throw new IllegalArgumentException("导入文件里没有账号");
        }
        int added = 0, updated = 0, skipped = 0;
        JSONArray failed = new JSONArray();
        Set<String> seen = new HashSet<>();
        for (int i = 0; i < incoming.length(); i++) {
            JSONObject item = incoming.optJSONObject(i);
            if (item == null) {
                skipped++;
                continue;
            }
            try {
                JSONObject cookies = item.optJSONObject("cookies");
                if ((cookies == null || cookies.length() == 0)
                        && !item.optString("cookie_header").isEmpty()) {
                    cookies = new JSONObject();
                    for (Map.Entry<String, String> e : parseCookieHeader(
                            item.optString("cookie_header")).entrySet()) {
                        put(cookies, e.getKey(), e.getValue());
                    }
                    put(item, "cookies", cookies);
                }
                String label = item.optString("label", "").trim();
                String sess = cookies == null ? ""
                        : cookies.optString("hatch_sess");
                String key = label.toLowerCase() + "|" + sess;
                if (cookies == null || cookies.length() == 0
                        || seen.contains(key)) {
                    skipped++;
                    continue;
                }
                seen.add(key);
                JSONObject target = null;
                if (!item.optString("id").isEmpty()) {
                    target = findRaw(item.optString("id"));
                }
                if (target == null && !sess.isEmpty()) {
                    for (int j = 0; j < accounts.length() && target == null; j++) {
                        JSONObject a = accounts.optJSONObject(j);
                        JSONObject ac = a == null ? null
                                : a.optJSONObject("cookies");
                        if (ac != null && sess.equals(
                                ac.optString("hatch_sess"))) {
                            target = a;
                        }
                    }
                }
                if (target == null && !label.isEmpty()) {
                    for (int j = 0; j < accounts.length() && target == null; j++) {
                        JSONObject a = accounts.optJSONObject(j);
                        if (a != null && label.equalsIgnoreCase(
                                a.optString("label"))) {
                            target = a;
                        }
                    }
                }
                if (target != null) {
                    JSONObject patch = copy(item);
                    patch.remove("id");
                    updateAccount(target.optString("id"), patch);
                    updated++;
                } else {
                    addAccount(item);
                    added++;
                }
            } catch (Exception e) {
                JSONObject f = new JSONObject();
                put(f, "label", item.optString("label", ""));
                put(f, "error", String.valueOf(e.getMessage()));
                failed.put(f);
            }
        }
        JSONObject out = new JSONObject();
        put(out, "ok", true);
        put(out, "added", added);
        put(out, "updated", updated);
        put(out, "skipped", skipped);
        put(out, "failed", failed);
        return out;
    }

    // ------------------------------------------------------------ 全局代理
    public synchronized String globalProxy() {
        return proxyState.optString("global", "");
    }

    public synchronized Set<String> overrides() {
        Set<String> out = new HashSet<>();
        JSONArray ov = proxyState.optJSONArray("overrides");
        if (ov != null) {
            for (int i = 0; i < ov.length(); i++) out.add(ov.optString(i));
        }
        return out;
    }

    private void markOverrideLocked(String aid, boolean on) {
        Set<String> ov = overrides();
        if (on) ov.add(aid);
        else ov.remove(aid);
        JSONArray arr = new JSONArray();
        List<String> sorted = new ArrayList<>(ov);
        java.util.Collections.sort(sorted);
        for (String s : sorted) arr.put(s);
        put(proxyState, "overrides", arr);
    }

    public synchronized void markOverride(String aid, boolean on) {
        markOverrideLocked(aid, on);
        saveProxy();
    }

    /**
     * 设全局代理并同步到没设单独代理的账号（照 main.py 代理模型）。
     * 返回同步账号数。
     */
    public synchronized int setGlobalProxy(String val) {
        put(proxyState, "global", val == null ? "" : val.trim());
        saveProxy();
        String g = globalProxy();
        Set<String> ov = overrides();
        int done = 0;
        for (int i = 0; i < accounts.length(); i++) {
            JSONObject a = accounts.optJSONObject(i);
            if (a == null || ov.contains(a.optString("id"))) continue;
            try {
                if (g.isEmpty()) {
                    put(a, "proxy", null);
                } else {
                    JSONObject p = new JSONObject();
                    put(p, "server", g);
                    put(a, "proxy", normalizeProxy(p));
                }
                done++;
            } catch (IllegalArgumentException ignored) {
            }
        }
        saveAccounts();
        return done;
    }

    /** 账号实际出口代理：单独代理优先，否则全局，否则直连("")。 */
    public synchronized String effectiveProxy(JSONObject rawAccount) {
        String own = proxyUrlOf(rawAccount);
        if (!own.isEmpty()) return own;
        return globalProxy();
    }

    // ------------------------------------------------------------ 设置
    public synchronized JSONObject settingsMap() {
        return copy(settings);
    }

    public synchronized void saveSettings(JSONObject vals) {
        Iterator<String> it = vals.keys();
        while (it.hasNext()) {
            String k = it.next();
            put(settings, k, vals.optString(k, ""));
        }
        writeObj("settings.json", settings);
    }

    public synchronized int settingInt(String key, int dflt) {
        try {
            String v = settings.optString(key, "").trim();
            return v.isEmpty() ? dflt : Integer.parseInt(v);
        } catch (NumberFormatException e) {
            return dflt;
        }
    }

    // ------------------------------------------------------------ 会话/私聊
    public synchronized String sessionId(String key) {
        String s = sessions.optString(key, "");
        return s.isEmpty() ? null : s;
    }

    public synchronized void saveSession(String key, String sessionId) {
        if (sessionId == null || sessionId.isEmpty()) sessions.remove(key);
        else put(sessions, key, sessionId);
        writeObj("sessions.json", sessions);
    }

    public synchronized JSONObject privateChat(String aid) {
        JSONObject c = chats.optJSONObject(aid);
        if (c == null) {
            c = new JSONObject();
            put(c, "messages", new JSONArray());
        }
        return copy(c);
    }

    public synchronized void appendPrivate(String aid, JSONArray msgs) {
        JSONObject cur = chats.optJSONObject(aid);
        if (cur == null) {
            cur = new JSONObject();
            put(cur, "messages", new JSONArray());
            put(chats, aid, cur);
        }
        JSONArray all = cur.optJSONArray("messages");
        if (all == null) {
            all = new JSONArray();
            put(cur, "messages", all);
        }
        for (int i = 0; i < msgs.length(); i++) all.put(msgs.opt(i));
        while (all.length() > 200) all.remove(0);
        put(cur, "updated_at", nowSec());
        JSONObject o = new JSONObject();
        put(o, "accounts", chats);
        writeObj("chats.json", o);
    }

    public synchronized void clearPrivate(String aid) {
        chats.remove(aid);
        JSONObject o = new JSONObject();
        put(o, "accounts", chats);
        writeObj("chats.json", o);
        saveSession(aid + ":private", null);
    }

    // ------------------------------------------------------------ 群/控制台/台账/画布
    public synchronized JSONArray groups() {
        return copyArr(groups);
    }

    public synchronized void saveGroups(JSONArray g) {
        groups = copyArr(g);
        JSONObject o = new JSONObject();
        put(o, "groups", groups);
        writeObj("groups.json", o);
    }

    public synchronized JSONObject consoleState() {
        return copy(consoleState);
    }

    public synchronized void saveConsoleState(JSONObject st) {
        consoleState = copy(st);
        writeObj("console.json", consoleState);
    }

    public synchronized JSONObject ledger() {
        JSONObject out = new JSONObject();
        put(out, "notes", ledger.optString("notes", ""));
        JSONArray p = ledger.optJSONArray("projects");
        put(out, "projects", p == null ? new JSONArray() : copyArr(p));
        return out;
    }

    public synchronized void saveLedger(JSONObject body) {
        ledger = copy(body);
        writeObj("ledger.json", ledger);
    }

    public synchronized JSONObject canvas() {
        return canvas == null ? null : copy(canvas);
    }

    public synchronized void saveCanvas(JSONObject body) {
        canvas = copy(body);
        writeObj("canvas.json", canvas);
    }

    // ------------------------------------------------------------ 任务
    public synchronized JSONArray genJobs() {
        return copyArr(genJobs);
    }

    public synchronized void saveGenJobs() {
        // 只留最近 100 条（照服务器版）
        while (genJobs.length() > 100) genJobs.remove(0);
        JSONObject o = new JSONObject();
        put(o, "tasks", genJobs);
        writeObj("gen_jobs.json", o);
    }

    public synchronized void putGenJob(JSONObject job) {
        String id = job.optString("id");
        for (int i = 0; i < genJobs.length(); i++) {
            JSONObject t = genJobs.optJSONObject(i);
            if (t != null && id.equals(t.optString("id"))) {
                try {
                    genJobs.put(i, copy(job));
                } catch (JSONException ignored) {
                }
                saveGenJobs();
                return;
            }
        }
        genJobs.put(copy(job));
        saveGenJobs();
    }

    public synchronized JSONObject genJob(String id) {
        for (int i = 0; i < genJobs.length(); i++) {
            JSONObject t = genJobs.optJSONObject(i);
            if (t != null && id != null && id.equals(t.optString("id"))) {
                return copy(t);
            }
        }
        return null;
    }

    public synchronized JSONArray groupTasks() {
        return copyArr(groupTasks);
    }

    public synchronized void saveGroupTasks() {
        while (groupTasks.length() > 200) groupTasks.remove(0);
        JSONObject o = new JSONObject();
        put(o, "tasks", groupTasks);
        writeObj("group_tasks.json", o);
    }

    public synchronized void putGroupTask(JSONObject task) {
        String id = task.optString("id");
        for (int i = 0; i < groupTasks.length(); i++) {
            JSONObject t = groupTasks.optJSONObject(i);
            if (t != null && id.equals(t.optString("id"))) {
                try {
                    groupTasks.put(i, copy(task));
                } catch (JSONException ignored) {
                }
                saveGroupTasks();
                return;
            }
        }
        groupTasks.put(copy(task));
        saveGroupTasks();
    }

    public synchronized JSONObject groupTask(String id) {
        for (int i = 0; i < groupTasks.length(); i++) {
            JSONObject t = groupTasks.optJSONObject(i);
            if (t != null && id != null && id.equals(t.optString("id"))) {
                return copy(t);
            }
        }
        return null;
    }

    public synchronized boolean deleteGroupTask(String id) {
        JSONArray kept = new JSONArray();
        boolean removed = false;
        for (int i = 0; i < groupTasks.length(); i++) {
            JSONObject t = groupTasks.optJSONObject(i);
            if (t != null && id != null && id.equals(t.optString("id"))) {
                removed = true;
            } else if (t != null) {
                kept.put(t);
            }
        }
        if (removed) {
            groupTasks = kept;
            saveGroupTasks();
        }
        return removed;
    }

    /** 清空任务记录（保留最近 keep 条已完成/失败，运行中不删）。 */
    public synchronized int clearGroupTasks(int keep) {
        List<JSONObject> done = new ArrayList<>();
        for (int i = groupTasks.length() - 1; i >= 0; i--) {
            JSONObject t = groupTasks.optJSONObject(i);
            if (t != null && !"running".equals(t.optString("status"))) {
                done.add(t);
            }
        }
        Set<String> drop = new HashSet<>();
        for (int i = Math.max(0, keep); i < done.size(); i++) {
            drop.add(done.get(i).optString("id"));
        }
        JSONArray kept = new JSONArray();
        int n = 0;
        for (int i = 0; i < groupTasks.length(); i++) {
            JSONObject t = groupTasks.optJSONObject(i);
            if (t != null && drop.contains(t.optString("id"))) n++;
            else if (t != null) kept.put(t);
        }
        groupTasks = kept;
        saveGroupTasks();
        return n;
    }

    public synchronized int clearGroupTasksOf(String gid) {
        JSONArray kept = new JSONArray();
        int n = 0;
        for (int i = 0; i < groupTasks.length(); i++) {
            JSONObject t = groupTasks.optJSONObject(i);
            if (t != null && gid != null && gid.equals(t.optString("group_id"))) {
                n++;
            } else if (t != null) {
                kept.put(t);
            }
        }
        groupTasks = kept;
        saveGroupTasks();
        return n;
    }
}
