package com.muse2api.workbench.local;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 最小 JSON 解析/生成（纯 Java，零依赖）。
 *
 * Android 有 org.json、桌面 JVM 没有，为保证同一份代码两边都能编译运行，
 * 这里自研一个够用的实现：对象→LinkedHashMap（保序），数组→ArrayList，
 * 字符串→String，整数→Long，小数/指数→Double，布尔→Boolean，null→null。
 * 生成时非 ASCII 字符转义为 \\uXXXX（与 Python json.dumps 默认行为一致，
 * 服务端两种都收，这样发出去的字节是纯 ASCII，不依赖字符集协商）。
 */
final class Json {
    private Json() {
    }

    // ---------- 解析 ----------

    static Object parse(String s) {
        if (s == null) {
            throw new IllegalArgumentException("JSON 为空");
        }
        Parser p = new Parser(s);
        p.skipWs();
        Object v = p.readValue();
        p.skipWs();
        if (!p.atEnd()) {
            throw new IllegalArgumentException("JSON 尾部有多余内容 @" + p.pos);
        }
        return v;
    }

    /** 解析失败返回 null，不抛异常（容忍服务端杂散行）。 */
    static Object parseQuiet(String s) {
        try {
            return parse(s);
        } catch (RuntimeException e) {
            return null;
        }
    }

    private static final class Parser {
        private final String s;
        private int pos;

        Parser(String s) {
            this.s = s;
        }

        boolean atEnd() {
            return pos >= s.length();
        }

        void skipWs() {
            while (pos < s.length()) {
                char c = s.charAt(pos);
                if (c == ' ' || c == '\t' || c == '\n' || c == '\r') {
                    pos++;
                } else {
                    break;
                }
            }
        }

        private char peek() {
            if (pos >= s.length()) {
                throw new IllegalArgumentException("JSON 意外结束");
            }
            return s.charAt(pos);
        }

        Object readValue() {
            char c = peek();
            if (c == '{') {
                return readObject();
            }
            if (c == '[') {
                return readArray();
            }
            if (c == '"') {
                return readString();
            }
            if (c == 't') {
                expect("true");
                return Boolean.TRUE;
            }
            if (c == 'f') {
                expect("false");
                return Boolean.FALSE;
            }
            if (c == 'n') {
                expect("null");
                return null;
            }
            return readNumber();
        }

        private void expect(String lit) {
            if (!s.startsWith(lit, pos)) {
                throw new IllegalArgumentException("JSON 字面量错误 @" + pos);
            }
            pos += lit.length();
        }

        private Map<String, Object> readObject() {
            Map<String, Object> out = new LinkedHashMap<String, Object>();
            pos++; // {
            skipWs();
            if (peek() == '}') {
                pos++;
                return out;
            }
            while (true) {
                skipWs();
                String key = readString();
                skipWs();
                if (peek() != ':') {
                    throw new IllegalArgumentException("JSON 对象缺冒号 @" + pos);
                }
                pos++;
                skipWs();
                out.put(key, readValue());
                skipWs();
                char c = peek();
                pos++;
                if (c == '}') {
                    return out;
                }
                if (c != ',') {
                    throw new IllegalArgumentException("JSON 对象分隔错误 @" + (pos - 1));
                }
            }
        }

        private List<Object> readArray() {
            List<Object> out = new ArrayList<Object>();
            pos++; // [
            skipWs();
            if (peek() == ']') {
                pos++;
                return out;
            }
            while (true) {
                skipWs();
                out.add(readValue());
                skipWs();
                char c = peek();
                pos++;
                if (c == ']') {
                    return out;
                }
                if (c != ',') {
                    throw new IllegalArgumentException("JSON 数组分隔错误 @" + (pos - 1));
                }
            }
        }

        private String readString() {
            if (peek() != '"') {
                throw new IllegalArgumentException("JSON 字符串缺引号 @" + pos);
            }
            pos++;
            StringBuilder sb = new StringBuilder();
            while (true) {
                if (pos >= s.length()) {
                    throw new IllegalArgumentException("JSON 字符串未闭合");
                }
                char c = s.charAt(pos++);
                if (c == '"') {
                    return sb.toString();
                }
                if (c != '\\') {
                    sb.append(c);
                    continue;
                }
                if (pos >= s.length()) {
                    throw new IllegalArgumentException("JSON 转义未闭合");
                }
                char e = s.charAt(pos++);
                switch (e) {
                    case '"': sb.append('"'); break;
                    case '\\': sb.append('\\'); break;
                    case '/': sb.append('/'); break;
                    case 'b': sb.append('\b'); break;
                    case 'f': sb.append('\f'); break;
                    case 'n': sb.append('\n'); break;
                    case 'r': sb.append('\r'); break;
                    case 't': sb.append('\t'); break;
                    case 'u':
                        if (pos + 4 > s.length()) {
                            throw new IllegalArgumentException("JSON \\u 转义不全");
                        }
                        int code = Integer.parseInt(s.substring(pos, pos + 4), 16);
                        pos += 4;
                        // 代理对两个 unicode 转义依次 append，char 序列天然拼回原字符
                        sb.append((char) code);
                        break;
                    default:
                        throw new IllegalArgumentException("JSON 未知转义 \\" + e);
                }
            }
        }

        private Object readNumber() {
            int start = pos;
            if (pos < s.length() && s.charAt(pos) == '-') {
                pos++;
            }
            boolean floating = false;
            while (pos < s.length()) {
                char c = s.charAt(pos);
                if (c >= '0' && c <= '9') {
                    pos++;
                } else if (c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-') {
                    if (c == '.' || c == 'e' || c == 'E') {
                        floating = true;
                    }
                    pos++;
                } else {
                    break;
                }
            }
            if (start == pos) {
                throw new IllegalArgumentException("JSON 数值错误 @" + start);
            }
            String num = s.substring(start, pos);
            try {
                if (!floating) {
                    return Long.valueOf(num);
                }
                return Double.valueOf(num);
            } catch (NumberFormatException ex) {
                try {
                    return Double.valueOf(num);
                } catch (NumberFormatException ex2) {
                    throw new IllegalArgumentException("JSON 数值错误: " + num);
                }
            }
        }
    }

    // ---------- 生成 ----------

    static String stringify(Object v) {
        StringBuilder sb = new StringBuilder();
        writeValue(sb, v);
        return sb.toString();
    }

    private static void writeValue(StringBuilder sb, Object v) {
        if (v == null) {
            sb.append("null");
        } else if (v instanceof String) {
            writeString(sb, (String) v);
        } else if (v instanceof Boolean) {
            sb.append(((Boolean) v).booleanValue() ? "true" : "false");
        } else if (v instanceof Number) {
            double d = ((Number) v).doubleValue();
            if (v instanceof Double || v instanceof Float) {
                if (Double.isNaN(d) || Double.isInfinite(d)) {
                    sb.append("null");
                    return;
                }
                if (d == Math.floor(d) && Math.abs(d) < 1e15) {
                    sb.append(Long.toString((long) d));
                    return;
                }
            }
            sb.append(v.toString());
        } else if (v instanceof Map) {
            sb.append('{');
            boolean first = true;
            for (Map.Entry<?, ?> e : ((Map<?, ?>) v).entrySet()) {
                if (!first) {
                    sb.append(',');
                }
                first = false;
                writeString(sb, String.valueOf(e.getKey()));
                sb.append(':');
                writeValue(sb, e.getValue());
            }
            sb.append('}');
        } else if (v instanceof Iterable) {
            sb.append('[');
            boolean first = true;
            for (Object item : (Iterable<?>) v) {
                if (!first) {
                    sb.append(',');
                }
                first = false;
                writeValue(sb, item);
            }
            sb.append(']');
        } else {
            writeString(sb, String.valueOf(v));
        }
    }

    private static void writeString(StringBuilder sb, String s) {
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\b': sb.append("\\b"); break;
                case '\f': sb.append("\\f"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (c < 0x20 || c > 0x7E) {
                        sb.append("\\u");
                        String hex = Integer.toHexString(c);
                        for (int j = hex.length(); j < 4; j++) {
                            sb.append('0');
                        }
                        sb.append(hex);
                    } else {
                        sb.append(c);
                    }
            }
        }
        sb.append('"');
    }

    // ---------- 取值小工具（容忍类型不符，返回 null/默认值） ----------

    @SuppressWarnings("unchecked")
    static Map<String, Object> asMap(Object v) {
        return v instanceof Map ? (Map<String, Object>) v : null;
    }

    @SuppressWarnings("unchecked")
    static List<Object> asList(Object v) {
        return v instanceof List ? (List<Object>) v : null;
    }

    /** 非空字符串（trim 后），否则 null；对照 Python _s()。 */
    static String str(Map<String, Object> map, String key) {
        if (map == null) {
            return null;
        }
        Object v = map.get(key);
        if (v instanceof String) {
            String t = ((String) v).trim();
            return t.isEmpty() ? null : t;
        }
        return null;
    }

    static String strAny(Object v) {
        if (v instanceof String) {
            String t = ((String) v).trim();
            return t.isEmpty() ? null : t;
        }
        return null;
    }

    static Map<String, Object> obj() {
        return new LinkedHashMap<String, Object>();
    }
}
