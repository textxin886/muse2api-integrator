package com.muse2api.workbench.local;

import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Semaphore;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 本地引擎：后台生成任务 + 账号调度（简化版 scheduler.py）+ 协议调用。
 *
 * 调度：生图/生视频/聊天自动选可用号（额度分高、久未用优先），
 * 额度失败标记冷却（指数退让，视频冷却只挡视频）并自动换号，
 * 登录失效标记 ok=false 跳过；私聊/群成员指定号不换号（不串上下文），
 * 但额度失败仍标记冷却。协议内核只经 MuseProtocol 接口调用，
 * cookie/代理从 LocalStore 取，cookie 不进日志。
 */
public final class LocalEngine {
    private final LocalStore store;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private final Semaphore gate = new Semaphore(4);
    private final Map<String, JSONObject> accountJobs = new ConcurrentHashMap<>();
    private final AtomicInteger rr = new AtomicInteger();

    public LocalEngine(LocalStore store) {
        this.store = store;
    }

    public interface AccountCall {
        JSONObject call(JSONObject rawAccount) throws Exception;
    }

    private static void put(JSONObject o, String k, Object v) {
        LocalStore.put(o, k, v);
    }

    private static String trunc(String s, int n) {
        if (s == null) return "";
        return s.length() > n ? s.substring(0, n) : s;
    }

    private static String errMsg(Exception e) {
        String m = e.getMessage();
        return trunc(m == null || m.isEmpty() ? e.toString() : m, 300);
    }

    // ------------------------------------------------------------ 后台生成任务
    /** 立刻返回任务号；body 在后台跑，结果/错误落任务记录（照 main.py）。 */
    public JSONObject startGenJob(String kind, Callable<JSONObject> body) {
        String tid = UUID.randomUUID().toString().replace("-", "")
                .substring(0, 12);
        JSONObject job = new JSONObject();
        put(job, "id", tid);
        put(job, "task_id", tid);
        put(job, "kind", kind);
        put(job, "status", "running");
        put(job, "created_at", LocalStore.nowSec());
        put(job, "finished_at", null);
        put(job, "result", null);
        put(job, "error", "");
        store.putGenJob(job);
        pool.execute(() -> {
            try {
                JSONObject r = body.call();
                put(job, "result", r);
                put(job, "status", "done");
            } catch (Exception e) {
                put(job, "status", "failed");
                put(job, "error", errMsg(e));
                if (e instanceof QuotaExhausted) {
                    put(job, "error_detail", ((QuotaExhausted) e).detail);
                }
            }
            put(job, "finished_at", LocalStore.nowSec());
            store.putGenJob(job);
        });
        JSONObject out = new JSONObject();
        put(out, "ok", true);
        put(out, "async", true);
        put(out, "id", tid);
        put(out, "task_id", tid);
        put(out, "kind", kind);
        put(out, "status", "running");
        return out;
    }

    public JSONObject genJobView(String tid) {
        JSONObject job = store.genJob(tid);
        if (job == null) return null;
        long created = job.optLong("created_at", LocalStore.nowSec());
        long finished = job.isNull("finished_at")
                ? LocalStore.nowSec() : job.optLong("finished_at");
        JSONObject out = new JSONObject();
        put(out, "id", tid);
        put(out, "task_id", tid);
        put(out, "kind", job.optString("kind"));
        put(out, "status", job.optString("status"));
        put(out, "elapsed_s", Math.max(0, finished - created));
        put(out, "error", job.optString("error", ""));
        put(out, "error_detail", job.has("error_detail")
                ? job.opt("error_detail") : null);
        if ("done".equals(job.optString("status"))) {
            put(out, "result", job.opt("result"));
        }
        return out;
    }

    // ------------------------------------------------------------ 账号后台任务（验活/额度/保活）
    public JSONObject startAccountJob(String kind, String aid,
                                      Callable<?> body) {
        String key = kind + ":" + aid;
        JSONObject existing = accountJobs.get(key);
        if (existing != null && "running".equals(existing.optString("status"))) {
            JSONObject out = new JSONObject();
            put(out, "ok", true);
            put(out, "started", false);
            put(out, "running", true);
            put(out, "job", LocalStore.copy(existing));
            return out;
        }
        JSONObject job = new JSONObject();
        put(job, "kind", kind);
        put(job, "account_id", aid);
        put(job, "status", "running");
        put(job, "started_at", LocalStore.nowSec());
        put(job, "finished_at", null);
        put(job, "error", "");
        accountJobs.put(key, job);
        pool.execute(() -> {
            try {
                body.call();
                put(job, "status", "done");
            } catch (Exception e) {
                put(job, "status", "failed");
                put(job, "error", errMsg(e));
            }
            put(job, "finished_at", LocalStore.nowSec());
        });
        JSONObject out = new JSONObject();
        put(out, "ok", true);
        put(out, "started", true);
        put(out, "running", true);
        put(out, "job", LocalStore.copy(job));
        return out;
    }

    public JSONArray accountJobs() {
        JSONArray out = new JSONArray();
        for (JSONObject j : accountJobs.values()) out.put(LocalStore.copy(j));
        return out;
    }

    /** 验活：authCheck 经账号代理；结果落 ok/note/checked_at。 */
    public JSONObject testAccount(String aid) throws Exception {
        JSONObject raw = store.rawAccount(aid);
        if (raw == null) throw new IllegalArgumentException("账号不存在");
        boolean ok;
        try {
            ok = MuseProtocol.authCheck(LocalStore.cookieHeaderOf(raw),
                    store.effectiveProxy(raw));
        } catch (Exception e) {
            JSONObject patch = new JSONObject();
            put(patch, "ok", false);
            put(patch, "checked_at", LocalStore.nowSec());
            put(patch, "note", "验活失败：" + errMsg(e));
            store.updateAccount(aid, patch);
            throw e;
        }
        JSONObject patch = new JSONObject();
        put(patch, "ok", ok);
        put(patch, "checked_at", LocalStore.nowSec());
        put(patch, "note", ok ? "" : "登录已失效，请重新上号");
        if (ok) put(patch, "last_keepalive", LocalStore.nowSec());
        return store.updateAccount(aid, patch);
    }

    /** 保活：逐个验活（本地简化版，不做 VM 唤醒）。 */
    public JSONObject keepaliveAll() {
        int ok = 0, fail = 0;
        for (JSONObject raw : store.rawAccounts()) {
            if (!raw.optBoolean("enabled", true)) continue;
            try {
                testAccount(raw.optString("id"));
                ok++;
            } catch (Exception e) {
                fail++;
            }
        }
        JSONObject out = new JSONObject();
        put(out, "ok", true);
        put(out, "checked", ok + fail);
        put(out, "alive", ok);
        put(out, "failed", fail);
        return out;
    }

    // ------------------------------------------------------------ 额度分类/冷却（简化 scheduler.py）
    static final class QuotaExhausted extends RuntimeException {
        final JSONObject detail;

        QuotaExhausted(JSONObject detail) {
            super(detail.optString("message", "账号额度已用完"));
            this.detail = detail;
        }
    }

    private static final class QuotaCls {
        String kind, scope, label;
    }

    static QuotaCls classifyQuota(String text) {
        String t = text == null ? "" : text;
        String low = t.toLowerCase(Locale.ROOT);
        QuotaCls c = new QuotaCls();
        if (low.contains("not available in your region")
                || low.contains("not available in your country")
                || t.contains("该地区暂不支持") || t.contains("所在地区不支持")
                || t.contains("地区不支持")) {
            c.kind = "region";
            c.label = "当前地区不支持该媒体生成";
        } else if (low.contains("video_weekly_budget_exhausted")
                || low.contains("media_weekly_budget_exhausted")
                || low.contains("weekly video generation limit")
                || low.contains("reached your weekly video")
                || (t.contains("视频") && (t.contains("近 7 天")
                || t.contains("近7天") || t.contains("周额度")
                || t.contains("本周") || t.contains("7 天的额度")
                || t.contains("7天的额度")))) {
            c.kind = "video_weekly";
            c.label = "视频周额度已用完";
        } else if (low.contains("video_daily_budget_exhausted")
                || low.contains("media_daily_budget_exhausted")
                || low.contains("daily video generation limit")
                || low.contains("reached your daily video")
                || (t.contains("视频") && (t.contains("今日额度")
                || t.contains("日额度") || t.contains("今天的额度")))) {
            c.kind = "video_daily";
            c.label = "视频日额度已用完";
        } else if ((low.contains("video") && low.contains("limit")
                && (low.contains("reached") || low.contains("exhaust")
                || low.contains("exceed") || low.contains("used up")))
                || (t.contains("视频") && t.contains("额度")
                && (t.contains("上限") || t.contains("用完")
                || t.contains("耗尽") || t.contains("限制")
                || t.contains("不足")))) {
            c.kind = "video_limit";
            c.label = "视频生成额度已达上限";
        } else if ((t.contains("图片") || t.contains("生图"))
                && t.contains("额度")
                && (t.contains("上限") || t.contains("用完")
                || t.contains("耗尽") || t.contains("限制")
                || t.contains("不足"))) {
            c.kind = "image_limit";
            c.label = "图片生成额度已达上限";
        } else if (t.contains("周额度")
                && (t.contains("用完") || t.contains("耗尽")
                || t.contains("上限"))) {
            c.kind = "weekly";
            c.label = "周额度已用完";
        } else if (t.contains("额度")
                && (t.contains("上限") || t.contains("用完")
                || t.contains("耗尽"))
                && (t.contains("生成") || t.contains("限制"))) {
            c.kind = "limit";
            c.label = "额度已达上限";
        } else {
            return null;
        }
        c.scope = c.kind.startsWith("video") ? "video"
                : "image_limit".equals(c.kind) ? "image" : "all";
        return c;
    }

    private static long cooldownSeconds(String kind, int streak) {
        long base;
        switch (kind) {
            case "video_weekly":
            case "region":
            case "weekly":
                base = 24L * 3600;
                break;
            case "video_daily":
                base = 6L * 3600;
                break;
            case "video_limit":
            case "image_limit":
                base = 3600;
                break;
            default:
                base = 1800;
        }
        long cap = ("video_weekly".equals(kind) || "weekly".equals(kind))
                ? 7L * 86400 : 24L * 3600;
        long secs = base << Math.min(10, Math.max(0, streak - 1));
        return Math.min(cap, secs);
    }

    private static long coolingUntil(JSONObject a, String scope, long now) {
        long until = 0;
        if ("video".equals(scope) || "all".equals(scope)) {
            until = Math.max(until, a.optLong("video_cooldown_until", 0));
        }
        if ("image".equals(scope) || "all".equals(scope)) {
            until = Math.max(until, a.optLong("image_cooldown_until", 0));
        }
        until = Math.max(until, a.optLong("quota_cooldown_until", 0));
        return until > now ? until : 0;
    }

    private static double schedulerScore(JSONObject a) {
        JSONObject q = a.optJSONObject("quota");
        double score = 0;
        if (q != null && q.has("weekly_used_pct")
                && !q.isNull("weekly_used_pct")) {
            score += Math.max(0, 100 - q.optDouble("weekly_used_pct", 100));
        } else {
            score += 50;  // 没刷过额度的号给中位分，不沉底
        }
        Double extra = LocalStore.parseExtra(
                q == null ? null : q.opt("extra_left"));
        if (extra != null && extra > 0) score += Math.log10(extra + 1) * 20;
        int okN = a.optInt("gen_ok", 0);
        int failN = a.optInt("gen_fail", 0);
        if (okN + failN >= 3) {
            score += ((double) okN / (okN + failN) - 0.5) * 40;
        }
        return score;
    }

    private List<JSONObject> candidates(String scope) {
        long now = LocalStore.nowSec();
        List<JSONObject> usable = new ArrayList<>();
        for (JSONObject a : store.rawAccounts()) {
            if (!a.optBoolean("enabled", true)) continue;
            if (a.has("ok") && !a.isNull("ok") && !a.optBoolean("ok")) continue;
            if (coolingUntil(a, scope, now) > 0) continue;
            usable.add(a);
        }
        Collections.sort(usable, new Comparator<JSONObject>() {
            @Override
            public int compare(JSONObject x, JSONObject y) {
                int c = Double.compare(schedulerScore(y), schedulerScore(x));
                if (c != 0) return c;
                return Long.compare(x.optLong("last_used", 0),
                        y.optLong("last_used", 0));
            }
        });
        // 同分档内轮转摊匀
        if (usable.size() > 1) {
            double top = schedulerScore(usable.get(0));
            int tier = 0;
            while (tier < usable.size()
                    && schedulerScore(usable.get(tier)) >= top - 5) tier++;
            if (tier > 1) {
                int start = Math.abs(rr.getAndIncrement()) % tier;
                List<JSONObject> rotated = new ArrayList<>();
                rotated.addAll(usable.subList(start, tier));
                rotated.addAll(usable.subList(0, start));
                rotated.addAll(usable.subList(tier, usable.size()));
                usable = rotated;
            }
        }
        return usable;
    }

    private JSONObject markCooldown(JSONObject account, QuotaCls cls) {
        long now = LocalStore.nowSec();
        String streakField = "video".equals(cls.scope)
                ? "video_quota_streak" : "quota_streak";
        int streak = account.optInt(streakField, 0) + 1;
        long until = now + cooldownSeconds(cls.kind, streak);
        JSONObject q = account.optJSONObject("quota");
        long resetAt = q == null ? 0 : q.optLong("weekly_reset_at", 0);
        if (("video_weekly".equals(cls.kind) || "weekly".equals(cls.kind))
                && resetAt > now) {
            until = Math.max(until, resetAt);
        }
        JSONObject patch = new JSONObject();
        put(patch, streakField, streak);
        put(patch, "gen_fail", account.optInt("gen_fail", 0) + 1);
        put(patch, "last_used", now);
        if ("video".equals(cls.scope)) {
            put(patch, "video_cooldown_until", until);
            put(patch, "video_cooldown_reason", cls.label);
            put(patch, "video_cooldown_kind", cls.kind);
        } else if ("image".equals(cls.scope)) {
            put(patch, "image_cooldown_until", until);
            put(patch, "image_cooldown_reason", cls.label);
        } else {
            put(patch, "quota_cooldown_until", until);
            put(patch, "quota_cooldown_reason", cls.label);
        }
        try {
            store.updateAccount(account.optString("id"), patch);
        } catch (Exception ignored) {
        }
        JSONObject info = new JSONObject();
        put(info, "id", account.optString("id"));
        put(info, "label", labelOf(account));
        put(info, "quota_kind", cls.kind);
        put(info, "quota_label", cls.label);
        put(info, "scope", cls.scope);
        put(info, "streak", streak);
        put(info, "cooldown_until", until);
        put(info, "cooldown_left_s", until - now);
        put(info, "reset_at", resetAt > 0 ? resetAt : null);
        return info;
    }

    private void markSuccess(JSONObject account) {
        JSONObject patch = new JSONObject();
        put(patch, "video_quota_streak", 0);
        put(patch, "quota_streak", 0);
        put(patch, "gen_ok", account.optInt("gen_ok", 0) + 1);
        put(patch, "last_used", LocalStore.nowSec());
        put(patch, "ok", true);
        try {
            store.updateAccount(account.optString("id"), patch);
        } catch (Exception ignored) {
        }
    }

    private static boolean isAuthFailure(String msg) {
        String low = msg == null ? "" : msg.toLowerCase(Locale.ROOT);
        return low.contains("401") || low.contains("unauthorized")
                || low.contains("needs auth") || low.contains("needs_auth")
                || low.contains("not logged in") || low.contains("login required")
                || msg != null && (msg.contains("登录失效")
                || msg.contains("登录已失效") || msg.contains("会话过期")
                || msg.contains("未登录") || msg.contains("重新登录")
                || msg.contains("重新上号"));
    }

    private void markFailure(JSONObject account, Exception e) {
        JSONObject patch = new JSONObject();
        put(patch, "gen_fail", account.optInt("gen_fail", 0) + 1);
        put(patch, "last_used", LocalStore.nowSec());
        if (isAuthFailure(e.getMessage())) {
            put(patch, "ok", false);
            put(patch, "note", "登录已失效，请重新上号");
        }
        try {
            store.updateAccount(account.optString("id"), patch);
        } catch (Exception ignored) {
        }
    }

    private static String labelOf(JSONObject a) {
        String l = a.optString("label", "");
        return l.isEmpty() ? a.optString("id") : l;
    }

    private static String fmtUntil(long ts) {
        return new SimpleDateFormat("MM-dd HH:mm", Locale.ROOT)
                .format(new Date(ts * 1000));
    }

    private static String fmtLeft(long secs) {
        secs = Math.max(0, secs);
        if (secs >= 86400) return (secs / 86400) + " 天 " + (secs % 86400 / 3600) + " 小时";
        if (secs >= 3600) return (secs / 3600) + " 小时 " + (secs % 3600 / 60) + " 分";
        if (secs >= 60) return (secs / 60) + " 分钟";
        return secs + " 秒";
    }

    /**
     * 按调度顺序逐号尝试（照 scheduler.run_with_fallback 简化）：
     * 额度失败冷却换号、登录失效标记跳过、其他失败换号（最多 5 个）。
     * pinnedId 非空只用该号。成功结果注入 account_id/account_label。
     */
    public JSONObject runWithFallback(String scope, String pinnedId,
                                      AccountCall fn) throws Exception {
        List<JSONObject> cands;
        if (pinnedId != null && !pinnedId.isEmpty()) {
            JSONObject raw = store.rawAccount(pinnedId);
            if (raw == null) throw new IllegalArgumentException("指定账号不存在");
            cands = new ArrayList<>();
            cands.add(raw);
        } else {
            cands = candidates(scope);
        }
        if (cands.isEmpty()) {
            long now = LocalStore.nowSec();
            List<JSONObject> cooling = new ArrayList<>();
            for (JSONObject a : store.rawAccounts()) {
                long until = coolingUntil(a, scope, now);
                if (until > 0) {
                    JSONObject c = new JSONObject();
                    put(c, "id", a.optString("id"));
                    put(c, "label", labelOf(a));
                    put(c, "cooldown_until", until);
                    put(c, "cooldown_left_s", until - now);
                    String reason = a.optString("video_cooldown_reason", "");
                    if (reason.isEmpty()) {
                        reason = a.optString("quota_cooldown_reason", "");
                    }
                    put(c, "reason", reason);
                    cooling.add(c);
                }
            }
            if (!cooling.isEmpty()) {
                Collections.sort(cooling, new Comparator<JSONObject>() {
                    @Override
                    public int compare(JSONObject x, JSONObject y) {
                        return Long.compare(x.optLong("cooldown_until"),
                                y.optLong("cooldown_until"));
                    }
                });
                JSONObject soon = cooling.get(0);
                JSONObject detail = new JSONObject();
                put(detail, "code", "all_cooling");
                put(detail, "scope", scope);
                put(detail, "message", "全部 " + cooling.size()
                        + " 个账号都在冷却中，最早恢复：" + soon.optString("label")
                        + "，" + fmtUntil(soon.optLong("cooldown_until"))
                        + "（约 " + fmtLeft(soon.optLong("cooldown_left_s"))
                        + "后）");
                JSONArray arr = new JSONArray();
                for (JSONObject c : cooling) arr.put(c);
                put(detail, "cooling", arr);
                put(detail, "tried", new JSONArray());
                throw new QuotaExhausted(detail);
            }
            throw new IllegalStateException(
                    "没有可用账号（账号池为空或全部停用/异常，请先上号）");
        }
        gate.acquire();
        try {
            JSONArray tried = new JSONArray();
            Exception lastErr = null;
            int maxTries = pinnedId != null && !pinnedId.isEmpty()
                    ? 1 : Math.min(5, cands.size());
            for (int i = 0; i < maxTries; i++) {
                JSONObject account = cands.get(i);
                try {
                    JSONObject result = fn.call(account);
                    markSuccess(account);
                    put(result, "account_id", account.optString("id"));
                    put(result, "account_label", labelOf(account));
                    JSONArray triedLabels = new JSONArray();
                    for (int j = 0; j < tried.length(); j++) {
                        JSONObject t = tried.optJSONObject(j);
                        if (t != null) triedLabels.put(t.optString("label"));
                    }
                    put(result, "tried_accounts", triedLabels);
                    return result;
                } catch (Exception e) {
                    lastErr = e;
                    QuotaCls cls = classifyQuota(e.getMessage());
                    if (cls != null) {
                        tried.put(markCooldown(account, cls));
                        continue;
                    }
                    markFailure(account, e);
                    JSONObject t = new JSONObject();
                    put(t, "id", account.optString("id"));
                    put(t, "label", labelOf(account));
                    put(t, "error", trunc(e.getMessage(), 200));
                    tried.put(t);
                    if (pinnedId != null && !pinnedId.isEmpty()) throw e;
                }
            }
            int quotaTried = 0;
            JSONObject soon = null;
            StringBuilder names = new StringBuilder();
            for (int j = 0; j < tried.length(); j++) {
                JSONObject t = tried.optJSONObject(j);
                if (t != null && t.has("quota_kind")) {
                    quotaTried++;
                    if (names.length() > 0) names.append("、");
                    names.append(t.optString("label"));
                    if (soon == null || t.optLong("cooldown_until")
                            < soon.optLong("cooldown_until")) {
                        soon = t;
                    }
                }
            }
            if (quotaTried > 0 && quotaTried == tried.length() && soon != null) {
                JSONObject detail = new JSONObject();
                put(detail, "code", "quota_exhausted");
                put(detail, "scope", scope);
                put(detail, "message", soon.optString("quota_label")
                        + "：已自动切换 " + quotaTried + " 个账号（" + names
                        + "）均额度不足，已标记冷却。最早恢复："
                        + soon.optString("label") + "，"
                        + fmtUntil(soon.optLong("cooldown_until")) + "（约 "
                        + fmtLeft(soon.optLong("cooldown_left_s")) + "后）");
                put(detail, "tried", tried);
                put(detail, "soonest", soon);
                throw new QuotaExhausted(detail);
            }
            if (lastErr != null) throw lastErr;
            throw new IllegalStateException("生成失败");
        } finally {
            gate.release();
        }
    }

    // ------------------------------------------------------------ 参考图/媒体落盘
    static final class Ref {
        byte[] data;
        String mime;
    }

    /** 参考图字符串（data URL / /media/ / http）→ 字节+mime。 */
    Ref decodeRef(String ref) throws Exception {
        if (ref == null || ref.isEmpty()) return null;
        if (ref.startsWith("data:")) {
            int comma = ref.indexOf(',');
            if (comma < 0) throw new IllegalArgumentException("参考图格式不对");
            String head = ref.substring(5, comma);
            String mime = head.split(";")[0];
            if (mime.isEmpty()) mime = "image/png";
            Ref r = new Ref();
            r.mime = mime;
            r.data = Base64.decode(ref.substring(comma + 1), Base64.DEFAULT);
            return r;
        }
        if (ref.startsWith("/media/")) {
            String name = new File(ref).getName();
            File f = new File(store.mediaDir, name);
            if (!f.isFile()) throw new IllegalArgumentException("参考图不存在：" + name);
            Ref r = new Ref();
            r.data = readFile(f, 32 * 1024 * 1024);
            r.mime = mimeOf(name);
            return r;
        }
        if (ref.startsWith("http://") || ref.startsWith("https://")) {
            HttpURLConnection c = (HttpURLConnection) new URL(ref).openConnection();
            c.setConnectTimeout(15000);
            c.setReadTimeout(60000);
            c.setRequestProperty("User-Agent", "muse2api-workbench-android");
            try {
                int code = c.getResponseCode();
                if (code != 200) {
                    throw new IllegalArgumentException(
                            "参考图下载失败（HTTP " + code + "）");
                }
                Ref r = new Ref();
                String ct = c.getContentType();
                r.mime = ct == null ? mimeOf(ref) : ct.split(";")[0].trim();
                try (InputStream in = c.getInputStream()) {
                    r.data = readStream(in, 32 * 1024 * 1024);
                }
                return r;
            } finally {
                c.disconnect();
            }
        }
        throw new IllegalArgumentException("参考图格式不支持");
    }

    List<Ref> decodeRefs(List<String> refs) throws Exception {
        List<Ref> out = new ArrayList<>();
        if (refs != null) {
            for (String s : refs) {
                Ref r = decodeRef(s);
                if (r != null && r.data != null && r.data.length > 0) out.add(r);
                if (out.size() >= 8) break;
            }
        }
        return out;
    }

    private static byte[] readFile(File f, int max) throws Exception {
        try (InputStream in = new FileInputStream(f)) {
            return readStream(in, max);
        }
    }

    private static byte[] readStream(InputStream in, int max) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[65536];
        int n;
        while ((n = in.read(buf)) > 0) {
            bos.write(buf, 0, n);
            if (bos.size() > max) {
                throw new IllegalArgumentException("文件过大");
            }
        }
        return bos.toByteArray();
    }

    public static String mimeOf(String name) {
        String s = name == null ? "" : name.toLowerCase(Locale.ROOT);
        int q = s.indexOf('?');
        if (q >= 0) s = s.substring(0, q);
        if (s.endsWith(".png")) return "image/png";
        if (s.endsWith(".jpg") || s.endsWith(".jpeg")) return "image/jpeg";
        if (s.endsWith(".webp")) return "image/webp";
        if (s.endsWith(".gif")) return "image/gif";
        if (s.endsWith(".mp4")) return "video/mp4";
        if (s.endsWith(".webm")) return "video/webm";
        if (s.endsWith(".mov")) return "video/quicktime";
        if (s.endsWith(".mp3")) return "audio/mpeg";
        if (s.endsWith(".wav")) return "audio/wav";
        return "application/octet-stream";
    }

    private static String extOf(String mime, String kind) {
        if (mime == null) return "video".equals(kind) ? ".mp4" : ".png";
        switch (mime) {
            case "image/png": return ".png";
            case "image/jpeg": return ".jpg";
            case "image/webp": return ".webp";
            case "image/gif": return ".gif";
            case "video/mp4": return ".mp4";
            case "video/webm": return ".webm";
            case "video/quicktime": return ".mov";
            case "audio/mpeg": return ".mp3";
            case "audio/wav": return ".wav";
            default: return "video".equals(kind) ? ".mp4" : ".png";
        }
    }

    /** 协议媒体落本地 media 目录，返回前端 media 形状。 */
    JSONObject saveMedia(MuseProtocol.Media m, String kind) throws Exception {
        JSONObject out = new JSONObject();
        String mime = m.mime == null || m.mime.isEmpty()
                ? ("video".equals(kind) ? "video/mp4" : "image/png") : m.mime;
        String k = mime.startsWith("video/") ? "video"
                : mime.startsWith("audio/") ? "audio" : "image";
        put(out, "kind", k);
        put(out, "mime_type", mime);
        if (m.data != null && m.data.length > 0) {
            String name = new SimpleDateFormat("yyyyMMdd_HHmmss", Locale.ROOT)
                    .format(new Date()) + "_"
                    + UUID.randomUUID().toString().replace("-", "")
                    .substring(0, 8) + extOf(mime, kind);
            File f = new File(store.mediaDir, name);
            try (FileOutputStream fos = new FileOutputStream(f)) {
                fos.write(m.data);
            }
            put(out, "name", name);
            put(out, "url", "/media/" + name);
            put(out, "size_bytes", m.data.length);
        } else if (m.url != null && !m.url.isEmpty()) {
            put(out, "name", "");
            put(out, "url", m.url);
            put(out, "size_bytes", 0);
        } else {
            return null;
        }
        return out;
    }

    JSONArray saveMediaList(List<MuseProtocol.Media> media, String kind)
            throws Exception {
        JSONArray out = new JSONArray();
        if (media != null) {
            for (MuseProtocol.Media m : media) {
                if (m == null) continue;
                JSONObject saved = saveMedia(m, kind);
                if (saved != null) out.put(saved);
            }
        }
        return out;
    }

    // ------------------------------------------------------------ 协议对话
    private long timeoutMs(String key, int dfltSec) {
        int sec = store.settingInt(key, dfltSec);
        if (sec <= 0) sec = dfltSec;
        return sec * 1000L;
    }

    /**
     * 指定号对话：session 按 账号+scope 落盘恢复；无 session（新会话）时
     * 把 system+历史回放进首条 prompt 兜底上下文（照 protocol_kernel）。
     * history 为 [{role,content}]，message 为末条 user。
     */
    public MuseProtocol.Result chatPinned(JSONObject raw, String scope,
                                          String system, JSONArray history,
                                          String message, List<String> refStrs,
                                          long timeoutMs) throws Exception {
        String key = raw.optString("id") + ":" + scope;
        String sessionId = store.sessionId(key);
        StringBuilder prompt = new StringBuilder();
        if (sessionId == null) {
            if (system != null && !system.trim().isEmpty()) {
                prompt.append(system.trim()).append("\n\n");
            }
            List<JSONObject> prior = new ArrayList<>();
            if (history != null) {
                for (int i = 0; i < history.length(); i++) {
                    JSONObject m = history.optJSONObject(i);
                    if (m == null) continue;
                    String role = m.optString("role");
                    if (("user".equals(role) || "assistant".equals(role))
                            && !m.optString("content").trim().isEmpty()) {
                        prior.add(m);
                    }
                }
            }
            if (prior.size() > 20) prior = prior.subList(prior.size() - 20, prior.size());
            if (!prior.isEmpty()) {
                prompt.append("[此前对话记录，请延续上下文]\n");
                for (JSONObject m : prior) {
                    prompt.append("user".equals(m.optString("role")) ? "我：" : "你：")
                            .append(trunc(m.optString("content"), 1500))
                            .append('\n');
                }
                prompt.append("[记录结束，以下是新消息]\n\n");
            }
        }
        prompt.append(message);
        List<Ref> refs = decodeRefs(refStrs);
        List<byte[]> datas = new ArrayList<>();
        List<String> mimes = new ArrayList<>();
        for (Ref r : refs) {
            datas.add(r.data);
            mimes.add(r.mime);
        }
        MuseProtocol.Result result;
        try {
            result = MuseProtocol.chat(
                    LocalStore.cookieHeaderOf(raw), store.effectiveProxy(raw),
                    sessionId, prompt.toString(), datas, mimes, null,
                    timeoutMs);
        } catch (Exception e) {
            // 登录失效时旧 session 已无意义，清掉免得重上号后还续旧会话
            if (isAuthFailure(e.getMessage())) store.saveSession(key, null);
            throw e;
        }
        if (result != null && result.sessionId != null
                && !result.sessionId.isEmpty()) {
            store.saveSession(key, result.sessionId);
        }
        return result;
    }

    /** 聊天内生图/生视频指令（照 console.parse_media_command）。 */
    private static final Pattern MEDIA_RE = Pattern.compile(
            "^\\s*(?:/(?:生图|图片|image)|(?:生成图片|生图|画一张|画个))\\s*[:：]?\\s*(.+)$"
                    + "|^\\s*(?:/(?:生视频|视频|video)|(?:生成视频|生视频))\\s*[:：]?\\s*(.+)$",
            Pattern.DOTALL);

    /** 返回 [kind, prompt] 或 null。 */
    public static String[] parseMediaCommand(String text) {
        String t = (text == null ? "" : text)
                .replaceFirst("^\\s*(?:@\\S+\\s+)+", "");
        Matcher m = MEDIA_RE.matcher(t);
        if (!m.matches()) return null;
        if (m.group(1) != null) return new String[]{"image", m.group(1).trim()};
        return new String[]{"video",
                m.group(2) == null ? "" : m.group(2).trim()};
    }

    /** 生图/生视频 prompt 包装（照 muse_protocol.build_media_prompt）。 */
    public static String buildMediaPrompt(String kind, String prompt,
                                          boolean hasRefs, String ratio,
                                          String durationNote) {
        String p = prompt == null ? "" : prompt.trim();
        List<String> parts = new ArrayList<>();
        if ("video".equals(kind)) {
            if (hasRefs) {
                parts.add("基于我本次上传附带的参考图片生成视频"
                        + "（以第一张作为起始帧/主要参考，其余作主体与风格参考；"
                        + "严禁使用历史图片或其他图像）：" + p);
            } else {
                parts.add("全新文生视频创作（纯文本生成，严禁参考任何历史图片"
                        + "或上下文）：生成一个视频：" + p);
            }
            if (durationNote != null && !durationNote.isEmpty()) {
                parts.add(durationNote);
            }
            parts.add("通道要求：请直接使用 Muse 内置通道立即生成并交付成品"
                    + "视频文件，无需向我确认通道或连接，不要只记待生成清单；"
                    + "严禁在生成前停下来核对细节、反问定版或只输出选项等我确认，"
                    + "必须直接生成并交付完整成品视频");
        } else {
            if (hasRefs) {
                parts.add("基于我本次上传附带的参考图片进行生图/编辑，"
                        + "输出一张图片：" + p);
            } else {
                parts.add("全新文生图创作（未提供参考图，请勿查找历史相册或"
                        + "向用户索要原图，直接根据文字描述从零生成一张全新图片）："
                        + p);
            }
            parts.add("直出要求：请直接按上述要求一次生成并交付成品图片，"
                    + "严禁在生图前停下来核对细节冲突、反问定版或只输出"
                    + "版式选项等我确认");
        }
        if (ratio != null && !ratio.trim().isEmpty()) {
            parts.add("画面比例严格为 " + ratio.trim());
        }
        StringBuilder sb = new StringBuilder();
        for (String part : parts) {
            if (sb.length() > 0) sb.append("，");
            sb.append(part);
        }
        return sb.toString();
    }

    /**
     * 媒体生成（画布/聊天指令共用）：调度选号（pinnedId 非空指定号），
     * 结果媒体落本地。返回形状照 protocol_media：
     * {kind,url,mime_type,size_bytes,media[],text,session_id}。
     */
    public JSONObject generateMedia(final String kind, final String prompt,
                                    final List<String> refStrs,
                                    final String ratio,
                                    final Double dur,
                                    final String scope,
                                    String pinnedId) throws Exception {
        final String durationNote = dur != null && dur > 0
                ? "时长严格为 " + trimNum(dur) + " 秒" : "";
        return runWithFallback(kind, pinnedId, new AccountCall() {
            @Override
            public JSONObject call(JSONObject raw) throws Exception {
                String full = buildMediaPrompt(kind, prompt,
                        refStrs != null && !refStrs.isEmpty(), ratio,
                        durationNote);
                long timeout = "video".equals(kind)
                        ? timeoutMs("MUSE2API_VIDEO_TIMEOUT", 900)
                        : timeoutMs("MUSE2API_IMAGE_TIMEOUT", 300);
                MuseProtocol.Result r = chatPinned(raw, scope, null, null,
                        full, refStrs, timeout);
                JSONArray media = saveMediaList(
                        r == null ? null : r.media, kind);
                // 只保留目标类型媒体（有的话），避免缩略图抢首位
                JSONArray typed = new JSONArray();
                for (int i = 0; i < media.length(); i++) {
                    JSONObject m = media.optJSONObject(i);
                    if (m != null && kind.equals(m.optString("kind"))) {
                        typed.put(m);
                    }
                }
                if (typed.length() > 0) media = typed;
                if (media.length() == 0) {
                    String text = r == null ? "" : trunc(r.text, 300);
                    throw new IllegalStateException("未收到"
                            + ("video".equals(kind) ? "视频" : "图片")
                            + "结果，请重试" + (text.isEmpty() ? ""
                            : "（回复：" + text + "）"));
                }
                JSONObject first = media.optJSONObject(0);
                JSONObject out = new JSONObject();
                put(out, "kind", kind);
                put(out, "url", first.optString("url"));
                put(out, "mime_type", first.optString("mime_type"));
                put(out, "size_bytes", first.optLong("size_bytes", 0));
                put(out, "media", media);
                put(out, "text", r == null || r.text == null ? "" : r.text);
                put(out, "session_id", r == null ? null : r.sessionId);
                return out;
            }
        });
    }

    private static String trimNum(double d) {
        if (d == Math.floor(d)) return String.valueOf((long) d);
        return String.valueOf(d);
    }

    /**
     * 控制台对话（私聊/群成员）：生图生视频指令走媒体通道（指定号不换号），
     * 其余走协议对话。返回 {reply, media[], channel_used, fallback}。
     */
    public JSONObject consoleReply(JSONObject raw, String scope,
                                   String system, JSONArray history,
                                   String message,
                                   List<String> attachments) throws Exception {
        String[] cmd = parseMediaCommand(message);
        if (cmd != null) {
            JSONObject r = generateMedia(cmd[0], cmd[1], attachments,
                    null, null, scope, raw.optString("id"));
            JSONArray media = new JSONArray();
            JSONArray src = r.optJSONArray("media");
            if (src != null) {
                for (int i = 0; i < src.length(); i++) {
                    JSONObject m = src.optJSONObject(i);
                    if (m == null || m.optString("url").isEmpty()) continue;
                    JSONObject o = new JSONObject();
                    put(o, "kind", m.optString("kind", cmd[0]));
                    put(o, "url", m.optString("url"));
                    put(o, "mime_type", m.optString("mime_type", ""));
                    put(o, "name", m.optString("name", ""));
                    media.put(o);
                }
            }
            JSONObject out = new JSONObject();
            String text = r.optString("text", "");
            put(out, "reply", text.isEmpty()
                    ? "已生成" + ("image".equals(cmd[0]) ? "图片" : "视频")
                    : text);
            put(out, "media", media);
            put(out, "channel_used", "protocol");
            put(out, "fallback", false);
            return out;
        }
        // 普通对话也走调度记账（指定号，额度/登录失败标记）
        return runWithFallback("all", raw.optString("id"),
                new AccountCall() {
                    @Override
                    public JSONObject call(JSONObject account) throws Exception {
                        MuseProtocol.Result r = chatPinned(account, scope,
                                system, history, message, attachments,
                                timeoutMs("MUSE2API_CHAT_TIMEOUT", 300));
                        JSONArray media = saveMediaList(
                                r == null ? null : r.media, "image");
                        JSONObject out = new JSONObject();
                        put(out, "reply",
                                r == null || r.text == null ? "" : r.text);
                        put(out, "media", media);
                        put(out, "channel_used", "protocol");
                        put(out, "fallback", false);
                        return out;
                    }
                });
    }

    /** 群聊/单聊（/api/chat*）：自动选号，成员人设走 system。 */
    public JSONObject memberChat(String scope, String system,
                                 JSONArray history, String message)
            throws Exception {
        return runWithFallback("all", null, new AccountCall() {
            @Override
            public JSONObject call(JSONObject account) throws Exception {
                MuseProtocol.Result r = chatPinned(account, scope, system,
                        history, message, null,
                        timeoutMs("MUSE2API_CHAT_TIMEOUT", 300));
                JSONObject out = new JSONObject();
                put(out, "reply", r == null || r.text == null ? "" : r.text);
                put(out, "media", saveMediaList(
                        r == null ? null : r.media, "image"));
                return out;
            }
        });
    }

    // ------------------------------------------------------------ 群聊派活（简化 console.py 四模式）
    public JSONObject startGroupTask(final JSONObject group,
                                     final String message, String modeIn,
                                     int relayLimitIn, final String kind,
                                     final String sourceTaskId,
                                     final List<String> attachments) {
        final String mode = ("parallel".equals(modeIn) || "review".equals(modeIn)
                || "relay".equals(modeIn) || "commander".equals(modeIn))
                ? modeIn : "parallel";
        final int relayLimit = Math.max(1, Math.min(3, relayLimitIn));
        JSONArray members = group.optJSONArray("members");
        final List<JSONObject> memberList = new ArrayList<>();
        if (members != null) {
            for (int i = 0; i < members.length(); i++) {
                JSONObject m = members.optJSONObject(i);
                if (m != null) memberList.add(m);
            }
        }
        final List<JSONObject> targets = mentioned(message, memberList);
        final JSONObject task = new JSONObject();
        put(task, "id", UUID.randomUUID().toString().replace("-", "")
                .substring(0, 12));
        put(task, "group_id", group.optString("id"));
        put(task, "group_name", group.optString("name"));
        put(task, "mode", mode);
        put(task, "kind", kind == null ? "" : kind);
        put(task, "relay_limit", "relay".equals(mode) ? relayLimit : null);
        put(task, "channel", "protocol");
        put(task, "message", message);
        put(task, "status", "running");
        put(task, "created_at", LocalStore.nowSec());
        put(task, "finished_at", null);
        put(task, "replies", new JSONArray());
        put(task, "summary", "");
        JSONArray atts = new JSONArray();
        if (attachments != null) {
            for (String u : attachments) {
                JSONObject o = new JSONObject();
                put(o, "kind", "image");
                put(o, "url", u);
                atts.put(o);
            }
        }
        put(task, "attachments", atts);
        store.putGroupTask(task);

        final JSONArray history = new JSONArray();
        JSONArray gh = group.optJSONArray("history");
        if (gh != null) {
            int from = Math.max(0, gh.length() - 10);
            for (int i = from; i < gh.length(); i++) {
                JSONObject h = gh.optJSONObject(i);
                if (h == null) continue;
                JSONObject u = new JSONObject();
                put(u, "role", "user");
                put(u, "content", h.optString("message", ""));
                history.put(u);
                JSONArray rs = h.optJSONArray("replies");
                if (rs != null) {
                    for (int j = 0; j < rs.length(); j++) {
                        JSONObject r = rs.optJSONObject(j);
                        if (r != null && !r.optString("reply").isEmpty()) {
                            JSONObject a = new JSONObject();
                            put(a, "role", "assistant");
                            put(a, "content", "【" + r.optString("label")
                                    + "】" + r.optString("reply"));
                            history.put(a);
                        }
                    }
                }
            }
        }
        final String scope = "group:" + group.optString("id");

        pool.execute(() -> {
            try {
                if ("conclude".equals(kind)) {
                    runConclude(task, group, targets, memberList, scope,
                            sourceTaskId);
                } else if ("commander".equals(mode) && !targets.isEmpty()) {
                    runCommander(task, targets, history, message, scope,
                            attachments);
                } else if ("review".equals(mode) && !targets.isEmpty()) {
                    runReview(task, targets, history, message, scope,
                            attachments);
                } else if ("relay".equals(mode) && !targets.isEmpty()) {
                    runRelay(task, targets, memberList, history, message,
                            scope, relayLimit, attachments);
                } else {
                    List<JSONObject> rs = parallelReplies(targets, history,
                            message, scope, "", attachments);
                    setReplies(task, rs);
                    put(task, "summary", "并行 " + doneCount(rs) + "/"
                            + rs.size() + " 完成");
                }
                put(task, "status", "done");
            } catch (Exception e) {
                put(task, "status", "failed");
                put(task, "summary", errMsg(e));
            }
            put(task, "finished_at", LocalStore.nowSec());
            store.putGroupTask(task);
            if (!"conclude".equals(kind)) {
                appendGroupHistory(group, task, message, mode);
            }
        });
        return LocalStore.copy(task);
    }

    private void appendGroupHistory(JSONObject group, JSONObject task,
                                    String message, String mode) {
        try {
            JSONArray groups = store.groups();
            for (int i = 0; i < groups.length(); i++) {
                JSONObject g = groups.optJSONObject(i);
                if (g == null || !group.optString("id")
                        .equals(g.optString("id"))) {
                    continue;
                }
                JSONArray hist = g.optJSONArray("history");
                if (hist == null) {
                    hist = new JSONArray();
                    put(g, "history", hist);
                }
                JSONObject entry = new JSONObject();
                put(entry, "message", message);
                put(entry, "mode", mode);
                put(entry, "task_id", task.optString("id"));
                put(entry, "at", task.optLong("created_at"));
                JSONArray replies = new JSONArray();
                JSONArray rs = task.optJSONArray("replies");
                if (rs != null) {
                    for (int j = 0; j < rs.length(); j++) {
                        JSONObject r = rs.optJSONObject(j);
                        if (r != null && "done".equals(r.optString("status"))) {
                            JSONObject o = new JSONObject();
                            put(o, "label", r.optString("label"));
                            put(o, "reply", trunc(r.optString("reply"), 2000));
                            replies.put(o);
                        }
                    }
                }
                put(entry, "replies", replies);
                hist.put(entry);
                while (hist.length() > 50) hist.remove(0);
                store.saveGroups(groups);
                return;
            }
        } catch (Exception ignored) {
        }
    }

    private static List<JSONObject> mentioned(String message,
                                              List<JSONObject> members) {
        List<JSONObject> hit = new ArrayList<>();
        for (JSONObject m : members) {
            if (message.contains("@" + m.optString("label"))
                    || message.contains("@" + m.optString("account_id"))) {
                hit.add(m);
            }
        }
        return hit.isEmpty() ? members : hit;
    }

    private static int doneCount(List<JSONObject> rs) {
        int n = 0;
        for (JSONObject r : rs) {
            if ("done".equals(r.optString("status"))) n++;
        }
        return n;
    }

    private void setReplies(JSONObject task, List<JSONObject> rs) {
        JSONArray arr = new JSONArray();
        for (JSONObject r : rs) arr.put(r);
        synchronized (task) {
            put(task, "replies", arr);
        }
        store.putGroupTask(task);
    }

    private JSONObject memberReply(JSONObject member, JSONArray history,
                                   String message, String scope, String kind,
                                   List<String> attachments) {
        long t0 = System.currentTimeMillis();
        JSONObject base = new JSONObject();
        put(base, "account_id", member.optString("account_id"));
        put(base, "label", member.optString("label"));
        put(base, "role_label", member.optString("role", "").trim());
        put(base, "kind", kind == null ? "" : kind);
        put(base, "at", LocalStore.nowSec());
        JSONObject raw = store.rawAccount(member.optString("account_id"));
        if (raw == null) {
            put(base, "status", "failed");
            put(base, "error", "成员账号不存在（可能已被删除）");
            put(base, "elapsed_s", 0);
            return base;
        }
        String system = "你是群成员「" + member.optString("label") + "」。"
                + member.optString("role", "");
        try {
            JSONObject r = consoleReply(raw, scope, system.trim(), history,
                    message, attachments);
            put(base, "status", "done");
            put(base, "reply", r.optString("reply", ""));
            put(base, "media", r.optJSONArray("media") == null
                    ? new JSONArray() : r.optJSONArray("media"));
            put(base, "channel_used", "protocol");
            put(base, "fallback", false);
        } catch (Exception e) {
            put(base, "status", "failed");
            put(base, "error", errMsg(e));
        }
        put(base, "elapsed_s",
                Math.round((System.currentTimeMillis() - t0) / 100.0) / 10.0);
        return base;
    }

    private List<JSONObject> parallelReplies(final List<JSONObject> targets,
                                             final JSONArray history,
                                             final String message,
                                             final String scope,
                                             final String kind,
                                             final List<String> attachments) {
        final JSONObject[] results = new JSONObject[targets.size()];
        List<Thread> threads = new ArrayList<>();
        for (int i = 0; i < targets.size(); i++) {
            final int idx = i;
            Thread t = new Thread(() -> results[idx] = memberReply(
                    targets.get(idx), history, message, scope, kind,
                    attachments));
            threads.add(t);
            t.start();
        }
        for (Thread t : threads) {
            try {
                t.join();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
        List<JSONObject> out = new ArrayList<>();
        for (JSONObject r : results) if (r != null) out.add(r);
        return out;
    }

    private void runReview(JSONObject task, List<JSONObject> targets,
                           JSONArray history, String message, String scope,
                           List<String> attachments) {
        List<JSONObject> chain = new ArrayList<>();
        for (int i = 0; i < targets.size(); i++) {
            String prompt;
            if (i == 0) {
                prompt = "评审流任务（你是第一棒，先给出你的方案）：" + message;
            } else {
                StringBuilder prior = new StringBuilder();
                for (JSONObject r : chain) {
                    if (prior.length() > 0) prior.append("\n\n");
                    prior.append("【").append(r.optString("label")).append("】")
                            .append(r.optString("reply").isEmpty()
                                    ? "失败：" + r.optString("error")
                                    : r.optString("reply"));
                }
                prompt = "评审流任务（你是第 " + (i + 1) + " 棒）：" + message
                        + "\n\n前面成员的回复：\n" + prior
                        + "\n\n请评审上面的方案：指出问题与遗漏，"
                        + "然后给出你改进后的完整版本，不要只重复前文。";
            }
            JSONObject r = memberReply(targets.get(i), history, prompt, scope,
                    "review", attachments);
            put(r, "hop", i + 1);
            chain.add(r);
            setReplies(task, chain);
        }
        put(task, "summary", "评审流 " + doneCount(chain) + "/" + chain.size()
                + " 完成，最后一棒为改进版");
    }

    private void runRelay(JSONObject task, List<JSONObject> targets,
                          List<JSONObject> members, JSONArray history,
                          String message, String scope, int relayLimit,
                          List<String> attachments) {
        List<JSONObject> all = new ArrayList<>();
        List<JSONObject> current = targets;
        int hops = 0;
        while (!current.isEmpty() && hops <= relayLimit) {
            String prompt;
            if (hops == 0) {
                prompt = message;
            } else {
                StringBuilder prior = new StringBuilder();
                for (JSONObject r : all) {
                    if (prior.length() > 0) prior.append("\n\n");
                    prior.append("【").append(r.optString("label")).append("】")
                            .append(r.optString("reply"));
                }
                StringBuilder names = new StringBuilder();
                for (JSONObject m : members) {
                    if (names.length() > 0) names.append("、");
                    names.append(m.optString("label"));
                }
                prompt = "接力任务（第 " + hops + " 跳，上一跳在回复里 @ 了你）："
                        + message + "\n\n到目前为止的讨论：\n" + prior
                        + "\n\n请接着往下推进；如果需要某位成员继续，"
                        + "在回复里写 @成员名 点名（成员：" + names
                        + "），不需要就不要 @ 任何人。";
            }
            List<JSONObject> rs = parallelReplies(current, history, prompt,
                    scope, "relay", attachments);
            for (JSONObject r : rs) put(r, "hop", hops);
            all.addAll(rs);
            setReplies(task, all);
            hops++;
            if (hops > relayLimit) break;
            List<String> just = new ArrayList<>();
            for (JSONObject r : rs) just.add(r.optString("account_id"));
            List<JSONObject> next = new ArrayList<>();
            for (JSONObject r : rs) {
                if (!"done".equals(r.optString("status"))) continue;
                String reply = r.optString("reply");
                for (JSONObject m : members) {
                    if (just.contains(m.optString("account_id"))) continue;
                    if ((reply.contains("@" + m.optString("label"))
                            || reply.contains("@" + m.optString("account_id")))
                            && !next.contains(m)) {
                        next.add(m);
                    }
                }
            }
            current = next;
        }
        put(task, "summary", "A2A 接力 " + Math.max(0, hops - 1) + " 跳，"
                + doneCount(all) + "/" + all.size() + " 完成");
    }

    private void runCommander(JSONObject task, List<JSONObject> targets,
                              JSONArray history, String message, String scope,
                              List<String> attachments) {
        JSONObject commander = targets.get(0);
        List<JSONObject> workers = targets.subList(1, targets.size());
        List<JSONObject> all = new ArrayList<>();
        if (workers.isEmpty()) {
            JSONObject r = memberReply(commander, history, message, scope,
                    "commander", attachments);
            all.add(r);
            setReplies(task, all);
            put(task, "summary", "指挥官 " + commander.optString("label")
                    + " 直接作答");
            return;
        }
        StringBuilder names = new StringBuilder();
        for (JSONObject w : workers) {
            if (names.length() > 0) names.append("、");
            names.append(w.optString("label"));
        }
        JSONObject plan = memberReply(commander, history,
                "指挥官任务：" + message + "\n先拆解并给每位成员分工，成员："
                        + names, scope, "commander", attachments);
        all.add(plan);
        setReplies(task, all);
        String workerPrompt = "总任务：" + message + "\n指挥官分工："
                + (plan.optString("reply").isEmpty()
                ? plan.optString("error") : plan.optString("reply"))
                + "\n只完成分给你的部分并汇报结果。";
        List<JSONObject> rs = parallelReplies(workers, history, workerPrompt,
                scope, "commander", attachments);
        all.addAll(rs);
        setReplies(task, all);
        List<JSONObject> done = new ArrayList<>();
        for (JSONObject r : rs) {
            if ("done".equals(r.optString("status"))) done.add(r);
        }
        if (!done.isEmpty()) {
            StringBuilder report = new StringBuilder();
            for (JSONObject r : done) {
                if (report.length() > 0) report.append("\n\n");
                report.append("【").append(r.optString("label")).append("】")
                        .append(trunc(r.optString("reply"), 2000));
            }
            JSONObject fin = memberReply(commander, history,
                    "你是指挥官。总任务：" + message + "\n\n成员汇报：\n" + report
                            + "\n\n请汇总成最终结论：先给结论，再列关键依据与待办，"
                            + "不要复述分工过程。", scope, "conclusion", null);
            all.add(fin);
            setReplies(task, all);
        }
        put(task, "summary", "指挥官 " + commander.optString("label") + " 派活，"
                + doneCount(all) + "/" + all.size() + " 完成");
    }

    private void runConclude(JSONObject task, JSONObject group,
                             List<JSONObject> targets,
                             List<JSONObject> members, String scope,
                             String sourceTaskId) {
        JSONObject src = sourceTaskId == null || sourceTaskId.isEmpty()
                ? null : store.groupTask(sourceTaskId);
        if (src == null) {
            JSONArray tasks = store.groupTasks();
            for (int i = tasks.length() - 1; i >= 0 && src == null; i--) {
                JSONObject t = tasks.optJSONObject(i);
                if (t != null && group.optString("id")
                        .equals(t.optString("group_id"))
                        && !task.optString("id").equals(t.optString("id"))
                        && t.optJSONArray("replies") != null
                        && t.optJSONArray("replies").length() > 0
                        && !"conclude".equals(t.optString("kind"))) {
                    src = t;
                }
            }
        }
        if (targets.isEmpty()) {
            throw new IllegalStateException("群里没有成员，无法沉淀结论");
        }
        if (src == null) {
            throw new IllegalStateException(
                    "还没有可沉淀的本轮回复，先发一轮任务");
        }
        StringBuilder body = new StringBuilder();
        JSONArray rs = src.optJSONArray("replies");
        if (rs != null) {
            for (int i = 0; i < rs.length(); i++) {
                JSONObject r = rs.optJSONObject(i);
                if (r == null) continue;
                if (body.length() > 0) body.append("\n\n");
                body.append("【").append(r.optString("label")).append("】")
                        .append(trunc(r.optString("reply").isEmpty()
                                ? "失败：" + r.optString("error")
                                : r.optString("reply"), 2000));
            }
        }
        JSONObject commander = targets.get(0);
        JSONObject r = memberReply(commander, new JSONArray(),
                "你是本群指挥官，请把下面这一轮讨论沉淀成结论。\n本轮话题："
                        + src.optString("message") + "\n\n各成员回复：\n" + body
                        + "\n\n输出格式：先一行「结论：…」，再列关键依据"
                        + "（注明是谁的观点），最后列分歧与待办。"
                        + "只汇总已有内容，不要引入新观点。",
                scope, "conclusion", null);
        List<JSONObject> all = new ArrayList<>();
        all.add(r);
        setReplies(task, all);
        put(task, "summary", "done".equals(r.optString("status"))
                ? "已沉淀本轮结论（" + commander.optString("label") + " 汇总）"
                : "沉淀结论失败");
    }
}
