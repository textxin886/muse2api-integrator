package com.muse2api.accountlogin;

import java.io.UnsupportedEncodingException;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

/**
 * 代理地址解析。每号独立代理，批量行第 4 段 / 全局代理框共用同一格式：
 *   socks5://用户:密码@主机:端口    socks5h:// 同上（服务端常用写法）
 *   http://用户:密码@主机:端口      https:// 同上
 *   用户:密码@主机:端口             省略协议默认 socks5
 *   主机:端口                       无账密，默认 socks5
 * 绑定到服务器时重组为完整 URL（服务端 normalize_proxy 要求带 scheme，
 * 凭据拆 {server, username, password} 落盘）；日志只打脱敏版。
 */
final class ProxySpec {
    final String scheme; // socks5 | http | https（socks5h/socks 归一为 socks5）
    final String host;
    final int port;
    final String user;   // 可空
    final String pass;   // 可空

    private ProxySpec(String scheme, String host, int port, String user, String pass) {
        this.scheme = scheme;
        this.host = host;
        this.port = port;
        this.user = user;
        this.pass = pass;
    }

    boolean hasAuth() { return user != null && !user.isEmpty(); }
    boolean isSocks() { return "socks5".equals(scheme); }

    /** 解析失败抛 IllegalArgumentException，消息不回显原文（可能含密码）。 */
    static ProxySpec parse(String raw) {
        if (raw == null) throw new IllegalArgumentException("代理为空");
        String s = raw.trim();
        if (s.isEmpty()) throw new IllegalArgumentException("代理为空");
        String scheme = "socks5";
        int schemeEnd = s.indexOf("://");
        if (schemeEnd > 0) {
            scheme = s.substring(0, schemeEnd).toLowerCase();
            s = s.substring(schemeEnd + 3);
            if (scheme.equals("socks") || scheme.equals("socks5h")) scheme = "socks5";
            if (!scheme.equals("socks5") && !scheme.equals("http") && !scheme.equals("https")) {
                throw new IllegalArgumentException(
                        "代理协议只支持 socks5/socks5h/http/https");
            }
        }
        // 去掉尾部路径（服务端也不接受带 path 的代理）
        int slash = s.indexOf('/');
        if (slash >= 0) s = s.substring(0, slash);

        String user = "", pass = "";
        int at = s.lastIndexOf('@');
        if (at >= 0) {
            String cred = s.substring(0, at);
            s = s.substring(at + 1);
            int colon = cred.indexOf(':');
            if (colon >= 0) {
                user = urlDecode(cred.substring(0, colon));
                pass = urlDecode(cred.substring(colon + 1));
            } else {
                user = urlDecode(cred);
            }
        }
        String host;
        int port;
        if (s.startsWith("[")) { // IPv6 [::1]:1080
            int close = s.indexOf(']');
            if (close < 0) throw new IllegalArgumentException("代理主机格式不对");
            host = s.substring(1, close);
            String rest = s.substring(close + 1);
            port = rest.startsWith(":") ? parsePort(rest.substring(1), scheme)
                    : defaultPort(scheme);
        } else {
            int colon = s.lastIndexOf(':');
            if (colon > 0) {
                host = s.substring(0, colon);
                port = parsePort(s.substring(colon + 1), scheme);
            } else {
                host = s;
                port = defaultPort(scheme);
            }
        }
        if (host.isEmpty() || host.contains(" ") || port < 1 || port > 65535) {
            throw new IllegalArgumentException(
                    "代理格式不对，应为 socks5://用户:密码@主机:端口");
        }
        return new ProxySpec(scheme, host, port, user, pass);
    }

    private static int defaultPort(String scheme) {
        return "https".equals(scheme) ? 443 : "http".equals(scheme) ? 80 : 1080;
    }

    private static int parsePort(String v, String scheme) {
        try {
            return Integer.parseInt(v.trim());
        } catch (NumberFormatException e) {
            throw new IllegalArgumentException("代理端口不是数字");
        }
    }

    /** WebView ProxyController 规则（Chromium 语法，不带账密）。 */
    String webViewRule() {
        return scheme + "://" + bracketHost() + ":" + port;
    }

    /** 绑定服务器账号用的完整 URL（含账密，勿进日志）。 */
    String serverUrl() {
        StringBuilder sb = new StringBuilder();
        sb.append(isSocks() ? "socks5h" : scheme).append("://");
        if (hasAuth()) {
            sb.append(urlEncode(user)).append(':').append(urlEncode(pass)).append('@');
        }
        sb.append(bracketHost()).append(':').append(port);
        return sb.toString();
    }

    /** 脱敏版，进日志：socks5://用户:***@主机:端口 */
    String masked() {
        return scheme + "://" + (hasAuth() ? user + ":***@" : "")
                + bracketHost() + ":" + port;
    }

    private String bracketHost() {
        return host.contains(":") && !host.startsWith("[") ? "[" + host + "]" : host;
    }

    private static String urlDecode(String v) {
        try {
            return URLDecoder.decode(v, StandardCharsets.UTF_8.name());
        } catch (UnsupportedEncodingException | IllegalArgumentException e) {
            return v;
        }
    }

    private static String urlEncode(String v) {
        try {
            return URLEncoder.encode(v, StandardCharsets.UTF_8.name())
                    .replace("+", "%20");
        } catch (UnsupportedEncodingException e) {
            return v;
        }
    }
}
