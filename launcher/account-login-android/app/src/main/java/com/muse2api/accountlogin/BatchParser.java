package com.muse2api.accountlogin;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 批量文本解析，与 exe 版 parseBatchLine 完全一致：
 *   标签|邮箱|密码|代理        代理可空，缺省用全局代理
 *   邮箱|密码|代理             标签自动取邮箱前缀
 *   邮箱 密码                  最简格式（分隔符 | 、Tab、逗号、空格均可）
 *   标签|hatch_sess=...; 其他=...   cookie 行，不登录直接同步
 * # 为注释行；标签重复跳过；格式不对的行只报行号，绝不回显原文（防密码进日志）。
 */
final class BatchParser {

    static final class Item {
        String label = "";
        String email = "";
        String password = "";
        String proxy = "";
        String cookieLine = "";
        int lineNo = 0;
        String status = "pending"; // pending|running|ok|fail
        String msg = "";
        int attempts = 0;
        boolean skipped = false; // 人工跳过的不进重试轮
    }

    static final class Parsed {
        final List<Item> items = new ArrayList<>();
        final List<String> warnings = new ArrayList<>();
    }

    static String safeLabel(String s) {
        if (s == null) return "";
        StringBuilder out = new StringBuilder();
        for (char c : s.trim().toCharArray()) {
            out.append((Character.isLetterOrDigit(c) || c == '.' || c == '_' || c == '-')
                    ? c : '_');
        }
        String v = out.toString();
        return (v.isEmpty() || v.equals(".") || v.equals("..")) ? "" : v;
    }

    static String maskEmail(String e) {
        if (e == null || e.isEmpty()) return "";
        int at = e.indexOf('@');
        if (at <= 0) return "***";
        return e.charAt(0) + "***" + e.substring(at);
    }

    private static boolean isEmail(String v) {
        int at = v.indexOf('@');
        return at > 0 && v.indexOf('.', at) > at;
    }

    private static boolean parseLine(String line, Item it) {
        String[] parts;
        if (line.contains("|")) parts = line.split("\\|", -1);
        else if (line.contains("\t")) parts = line.split("\t", -1);
        else if (line.contains(",")) parts = line.split(",", -1);
        else parts = line.split(" ", -1);
        List<String> f = new ArrayList<>();
        for (String x : parts) {
            x = x.trim();
            if (!x.isEmpty()) f.add(x);
        }
        if (f.isEmpty()) return false;
        if (f.size() >= 2 && f.get(1).contains("hatch_sess=")) {
            it.label = safeLabel(f.get(0));
            it.cookieLine = f.get(1);
            // cookie 行第 3 段若有，按代理处理（exe 版未取，这里兼容手写习惯）
            if (f.size() > 2) it.proxy = f.get(2);
            return !it.label.isEmpty();
        }
        int base = 0;
        if (isEmail(f.get(0))) {
            it.email = f.get(0);
            it.label = safeLabel(f.get(0).substring(0, f.get(0).indexOf('@')));
        } else if (f.size() >= 2 && isEmail(f.get(1))) {
            it.label = safeLabel(f.get(0));
            it.email = f.get(1);
            base = 1;
        } else {
            return false;
        }
        if (f.size() > base + 1) it.password = f.get(base + 1);
        if (f.size() > base + 2) it.proxy = f.get(base + 2);
        return !it.label.isEmpty();
    }

    static Parsed parse(String text) {
        Parsed out = new Parsed();
        if (text == null) return out;
        if (text.startsWith("\uFEFF")) text = text.substring(1); // BOM
        Map<String, Boolean> seen = new LinkedHashMap<>();
        String[] lines = text.split("\n", -1);
        for (int i = 0; i < lines.length; i++) {
            String line = lines[i].trim();
            if (line.isEmpty() || line.startsWith("#")) continue;
            Item it = new Item();
            it.lineNo = i + 1;
            if (!parseLine(line, it)) {
                out.warnings.add("✗ 第 " + it.lineNo
                        + " 行格式不对（应为 标签|邮箱|密码 或 邮箱|密码），已跳过");
                continue;
            }
            if (seen.containsKey(it.label)) {
                out.warnings.add("… " + it.label + " 标签重复，跳过第 " + it.lineNo + " 行");
                continue;
            }
            seen.put(it.label, Boolean.TRUE);
            out.items.add(it);
        }
        return out;
    }

    /** cookie 行拆成 name=value 映射（值里可含 =）。 */
    static Map<String, String> parseCookieLine(String cookieLine) {
        Map<String, String> map = new LinkedHashMap<>();
        for (String kv : cookieLine.split(";", -1)) {
            kv = kv.trim();
            int eq = kv.indexOf('=');
            if (eq > 0) {
                map.put(kv.substring(0, eq).trim(), kv.substring(eq + 1).trim());
            }
        }
        return map;
    }
}
