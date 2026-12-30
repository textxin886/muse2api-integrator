package com.muse2api.workbench.local;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;

import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * 代理 + HTTP 传输层（纯 Java，零依赖）。
 *
 * proxyUrl 格式："" 直连；socks5://[user:pass@]host:port、socks5h:// 同、
 * http://[user:pass@]host:port。HTTPS 请求与 WSS 都经 connectTcp() 走代理
 * （SOCKS5 握手含账密、HTTP CONNECT 含账密），代理配置非法/连接失败直接抛，
 * 绝不静默改直连——账号与出口 IP 的绑定关系不能被悄悄破坏。
 *
 * socks5 与 socks5h 的区别按惯例：socks5 本地解析目标域名后传 IP，
 * socks5h 把域名交给代理解析。
 */
final class ProxyNet {
    private ProxyNet() {
    }

    static final class Proxy {
        String scheme; // "" 直连 | socks5 | socks5h | http
        String host;
        int port;
        String user; // 可为 null
        String pass;

        boolean isDirect() {
            return scheme == null || scheme.isEmpty();
        }
    }

    static Proxy parseProxy(String proxyUrl) throws Exception {
        Proxy p = new Proxy();
        String t = proxyUrl == null ? "" : proxyUrl.trim();
        if (t.isEmpty()) {
            p.scheme = "";
            return p;
        }
        URI uri;
        try {
            uri = new URI(t);
        } catch (Exception e) {
            throw new Exception("代理地址格式无效: " + maskProxy(t));
        }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
        if (!scheme.equals("socks5") && !scheme.equals("socks5h")
                && !scheme.equals("http")) {
            throw new Exception("不支持的代理协议（仅 socks5/socks5h/http）: "
                    + maskProxy(t));
        }
        p.scheme = scheme;
        p.host = uri.getHost();
        if (p.host == null || p.host.isEmpty()) {
            throw new Exception("代理地址缺少主机: " + maskProxy(t));
        }
        p.port = uri.getPort();
        if (p.port < 0) {
            p.port = scheme.equals("http") ? 80 : 1080;
        }
        String userInfo = uri.getRawUserInfo();
        if (userInfo != null && !userInfo.isEmpty()) {
            int colon = userInfo.indexOf(':');
            if (colon >= 0) {
                p.user = percentDecode(userInfo.substring(0, colon));
                p.pass = percentDecode(userInfo.substring(colon + 1));
            } else {
                p.user = percentDecode(userInfo);
                p.pass = "";
            }
        }
        return p;
    }

    /** 报错时遮住代理账密。 */
    private static String maskProxy(String t) {
        int at = t.lastIndexOf('@');
        int schemeEnd = t.indexOf("://");
        if (at > 0 && schemeEnd >= 0 && at > schemeEnd) {
            return t.substring(0, schemeEnd + 3) + "***" + t.substring(at);
        }
        return t;
    }

    static String percentDecode(String s) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '%' && i + 2 < s.length()) {
                try {
                    out.write(Integer.parseInt(s.substring(i + 1, i + 3), 16));
                    i += 2;
                    continue;
                } catch (NumberFormatException e) {
                    // 落到普通字符处理
                }
            }
            byte[] b = String.valueOf(c).getBytes(StandardCharsets.UTF_8);
            out.write(b, 0, b.length);
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    static String percentEncode(String s, boolean keepSlash) {
        StringBuilder sb = new StringBuilder();
        byte[] bytes = s.getBytes(StandardCharsets.UTF_8);
        for (byte b : bytes) {
            int c = b & 0xFF;
            boolean unreserved = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
                    || (c >= '0' && c <= '9') || c == '-' || c == '_'
                    || c == '.' || c == '~' || (keepSlash && c == '/');
            if (unreserved) {
                sb.append((char) c);
            } else {
                sb.append('%');
                String hex = Integer.toHexString(c).toUpperCase();
                if (hex.length() < 2) {
                    sb.append('0');
                }
                sb.append(hex);
            }
        }
        return sb.toString();
    }

    // ---------- TCP 连接（直连 / SOCKS5 / HTTP CONNECT） ----------

    /**
     * 建一条到 host:port 的 TCP 连接；proxy 非直连时必须经代理，
     * 任何失败都抛异常，不回退直连。
     */
    static Socket connectTcp(String host, int port, Proxy proxy, int timeoutMs)
            throws Exception {
        if (proxy == null || proxy.isDirect()) {
            Socket sock = new Socket();
            sock.connect(new InetSocketAddress(host, port), timeoutMs);
            sock.setSoTimeout(timeoutMs);
            sock.setTcpNoDelay(true);
            return sock;
        }
        Socket sock = new Socket();
        try {
            sock.connect(new InetSocketAddress(proxy.host, proxy.port), timeoutMs);
            sock.setSoTimeout(timeoutMs);
            sock.setTcpNoDelay(true);
            if (proxy.scheme.equals("http")) {
                httpConnect(sock, host, port, proxy);
            } else {
                socks5Connect(sock, host, port, proxy,
                        proxy.scheme.equals("socks5h"));
            }
            return sock;
        } catch (Exception e) {
            try {
                sock.close();
            } catch (IOException ignored) {
            }
            throw e;
        }
    }

    private static void socks5Connect(Socket sock, String host, int port,
                                      Proxy proxy, boolean remoteDns)
            throws Exception {
        InputStream in = sock.getInputStream();
        OutputStream out = sock.getOutputStream();
        boolean hasAuth = proxy.user != null && !proxy.user.isEmpty();
        if (hasAuth) {
            out.write(new byte[]{0x05, 0x02, 0x00, 0x02});
        } else {
            out.write(new byte[]{0x05, 0x01, 0x00});
        }
        out.flush();
        byte[] greeting = readExactly(in, 2);
        if (greeting[0] != 0x05) {
            throw new Exception("SOCKS5 代理响应版本异常");
        }
        int method = greeting[1] & 0xFF;
        if (method == 0x02) {
            if (!hasAuth) {
                throw new Exception("SOCKS5 代理要求账密但未提供");
            }
            byte[] user = proxy.user.getBytes(StandardCharsets.UTF_8);
            byte[] pass = (proxy.pass == null ? "" : proxy.pass)
                    .getBytes(StandardCharsets.UTF_8);
            if (user.length > 255 || pass.length > 255) {
                throw new Exception("SOCKS5 代理账密过长");
            }
            ByteArrayOutputStream auth = new ByteArrayOutputStream();
            auth.write(0x01);
            auth.write(user.length);
            auth.write(user, 0, user.length);
            auth.write(pass.length);
            auth.write(pass, 0, pass.length);
            out.write(auth.toByteArray());
            out.flush();
            byte[] authResp = readExactly(in, 2);
            if (authResp[1] != 0x00) {
                throw new Exception("SOCKS5 代理账密认证失败");
            }
        } else if (method != 0x00) {
            throw new Exception("SOCKS5 代理不支持的认证方式: " + method);
        }
        ByteArrayOutputStream req = new ByteArrayOutputStream();
        req.write(0x05);
        req.write(0x01); // CONNECT
        req.write(0x00);
        if (remoteDns) {
            byte[] hb = host.getBytes(StandardCharsets.UTF_8);
            if (hb.length > 255) {
                throw new Exception("目标域名过长");
            }
            req.write(0x03);
            req.write(hb.length);
            req.write(hb, 0, hb.length);
        } else {
            InetAddress addr = InetAddress.getByName(host);
            byte[] ip = addr.getAddress();
            req.write(ip.length == 16 ? 0x04 : 0x01);
            req.write(ip, 0, ip.length);
        }
        req.write((port >>> 8) & 0xFF);
        req.write(port & 0xFF);
        out.write(req.toByteArray());
        out.flush();
        byte[] head = readExactly(in, 4);
        if (head[0] != 0x05) {
            throw new Exception("SOCKS5 代理 CONNECT 响应版本异常");
        }
        int rep = head[1] & 0xFF;
        if (rep != 0x00) {
            throw new Exception("SOCKS5 代理 CONNECT 失败，代码 " + rep
                    + "（目标 " + host + ":" + port + "）");
        }
        int atyp = head[3] & 0xFF;
        if (atyp == 0x01) {
            readExactly(in, 4);
        } else if (atyp == 0x03) {
            int len = readExactly(in, 1)[0] & 0xFF;
            readExactly(in, len);
        } else if (atyp == 0x04) {
            readExactly(in, 16);
        } else {
            throw new Exception("SOCKS5 代理响应地址类型异常: " + atyp);
        }
        readExactly(in, 2); // bound port
    }

    private static void httpConnect(Socket sock, String host, int port,
                                    Proxy proxy) throws Exception {
        OutputStream out = sock.getOutputStream();
        StringBuilder sb = new StringBuilder();
        sb.append("CONNECT ").append(host).append(':').append(port)
                .append(" HTTP/1.1\r\n");
        sb.append("Host: ").append(host).append(':').append(port).append("\r\n");
        if (proxy.user != null && !proxy.user.isEmpty()) {
            String cred = proxy.user + ":" + (proxy.pass == null ? "" : proxy.pass);
            sb.append("Proxy-Authorization: Basic ")
                    .append(Base64.getEncoder().encodeToString(
                            cred.getBytes(StandardCharsets.UTF_8)))
                    .append("\r\n");
        }
        sb.append("Proxy-Connection: keep-alive\r\n\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.UTF_8));
        out.flush();
        String head = readHeaderBlock(sock.getInputStream());
        String statusLine = head.split("\r\n", 2)[0];
        int status = parseStatusLine(statusLine);
        if (status < 200 || status >= 300) {
            throw new Exception("HTTP 代理 CONNECT 失败: " + statusLine);
        }
    }

    /** 在已建 TCP 之上套 TLS（SNI + 主机名校验）。 */
    static SSLSocket wrapTls(Socket sock, String host, int port, int timeoutMs)
            throws Exception {
        SSLSocketFactory factory =
                (SSLSocketFactory) SSLSocketFactory.getDefault();
        SSLSocket tls = (SSLSocket) factory.createSocket(sock, host, port, true);
        tls.setSoTimeout(timeoutMs);
        SSLParameters params = tls.getSSLParameters();
        params.setEndpointIdentificationAlgorithm("HTTPS");
        tls.setSSLParameters(params);
        tls.startHandshake();
        return tls;
    }

    // ---------- HTTP 请求 ----------

    static final class HttpResponse {
        int status;
        Map<String, String> headers = new LinkedHashMap<String, String>();
        byte[] body = new byte[0];

        String header(String name) {
            return headers.get(name.toLowerCase());
        }
    }

    /**
     * 一次 HTTP(S) 请求（Connection: close，不复用）。
     * followRedirects 时跟随至多 5 跳，跨主机时去掉 Cookie/Authorization。
     * maxBytes 超限抛异常（防把超大响应整吞进内存）。
     */
    static HttpResponse httpRequest(String method, String url,
                                    Map<String, String> headers, byte[] body,
                                    Proxy proxy, int timeoutMs, int maxBytes,
                                    boolean followRedirects) throws Exception {
        return httpRequestInner(method, url, headers, body, proxy, timeoutMs,
                maxBytes, followRedirects ? 5 : 0);
    }

    private static HttpResponse httpRequestInner(String method, String url,
                                                 Map<String, String> headers,
                                                 byte[] body, Proxy proxy,
                                                 int timeoutMs, int maxBytes,
                                                 int redirectsLeft)
            throws Exception {
        URI uri = new URI(url);
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
        if (!scheme.equals("http") && !scheme.equals("https")) {
            throw new Exception("不支持的 URL 协议: " + url);
        }
        String host = uri.getHost();
        if (host == null || host.isEmpty()) {
            throw new Exception("URL 缺少主机: " + url);
        }
        boolean tls = scheme.equals("https");
        int port = uri.getPort() >= 0 ? uri.getPort() : (tls ? 443 : 80);
        String path = uri.getRawPath();
        if (path == null || path.isEmpty()) {
            path = "/";
        }
        if (uri.getRawQuery() != null) {
            path += "?" + uri.getRawQuery();
        }
        Socket sock = connectTcp(host, port, proxy, timeoutMs);
        try {
            Socket conn = tls ? wrapTls(sock, host, port, timeoutMs) : sock;
            OutputStream out = conn.getOutputStream();
            StringBuilder sb = new StringBuilder();
            sb.append(method).append(' ').append(path).append(" HTTP/1.1\r\n");
            sb.append("Host: ").append(hostHeader(host, port, tls)).append("\r\n");
            sb.append("Connection: close\r\n");
            sb.append("Accept-Encoding: identity\r\n");
            if (headers != null) {
                for (Map.Entry<String, String> e : headers.entrySet()) {
                    sb.append(e.getKey()).append(": ").append(e.getValue())
                            .append("\r\n");
                }
            }
            if (body != null) {
                sb.append("Content-Length: ").append(body.length).append("\r\n");
            } else if ("POST".equals(method) || "PUT".equals(method)) {
                sb.append("Content-Length: 0\r\n");
            }
            sb.append("\r\n");
            out.write(sb.toString().getBytes(StandardCharsets.UTF_8));
            if (body != null && body.length > 0) {
                out.write(body);
            }
            out.flush();
            InputStream in = conn.getInputStream();
            HttpResponse resp = readHttpResponse(in, maxBytes);
            conn.close();
            if (redirectsLeft > 0 && resp.status >= 300 && resp.status < 400) {
                String location = resp.header("location");
                if (location != null && !location.isEmpty()) {
                    String next = new URI(url).resolve(location).toString();
                    Map<String, String> nextHeaders =
                            new LinkedHashMap<String, String>();
                    if (headers != null) {
                        nextHeaders.putAll(headers);
                    }
                    String nextHost = new URI(next).getHost();
                    if (nextHost == null || !nextHost.equalsIgnoreCase(host)) {
                        removeHeaderIgnoreCase(nextHeaders, "Cookie");
                        removeHeaderIgnoreCase(nextHeaders, "Authorization");
                    }
                    String nextMethod = resp.status == 303 ? "GET" : method;
                    byte[] nextBody = "GET".equals(nextMethod) ? null : body;
                    return httpRequestInner(nextMethod, next, nextHeaders,
                            nextBody, proxy, timeoutMs, maxBytes,
                            redirectsLeft - 1);
                }
            }
            return resp;
        } finally {
            try {
                sock.close();
            } catch (IOException ignored) {
            }
        }
    }

    private static void removeHeaderIgnoreCase(Map<String, String> headers,
                                               String name) {
        String found = null;
        for (String k : headers.keySet()) {
            if (k.equalsIgnoreCase(name)) {
                found = k;
                break;
            }
        }
        if (found != null) {
            headers.remove(found);
        }
    }

    static String hostHeader(String host, int port, boolean tls) {
        boolean standard = tls ? port == 443 : port == 80;
        return standard ? host : host + ":" + port;
    }

    static HttpResponse readHttpResponse(InputStream in, int maxBytes)
            throws Exception {
        String head = readHeaderBlock(in);
        String[] lines = head.split("\r\n");
        HttpResponse resp = new HttpResponse();
        resp.status = parseStatusLine(lines[0]);
        for (int i = 1; i < lines.length; i++) {
            int colon = lines[i].indexOf(':');
            if (colon > 0) {
                resp.headers.put(lines[i].substring(0, colon).trim().toLowerCase(),
                        lines[i].substring(colon + 1).trim());
            }
        }
        if (resp.status == 204 || resp.status == 304) {
            resp.body = new byte[0];
            return resp;
        }
        String te = resp.header("transfer-encoding");
        if (te != null && te.toLowerCase().contains("chunked")) {
            resp.body = readChunked(in, maxBytes);
            return resp;
        }
        String cl = resp.header("content-length");
        if (cl != null) {
            long n;
            try {
                n = Long.parseLong(cl.trim());
            } catch (NumberFormatException e) {
                n = -1;
            }
            if (n >= 0) {
                if (n > maxBytes) {
                    throw new Exception("响应超过大小上限 " + maxBytes + " 字节");
                }
                resp.body = readExactly(in, (int) n);
                return resp;
            }
        }
        resp.body = readUntilEof(in, maxBytes);
        return resp;
    }

    private static byte[] readChunked(InputStream in, int maxBytes)
            throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        while (true) {
            String line = readLine(in);
            int semi = line.indexOf(';');
            String sizeText = (semi >= 0 ? line.substring(0, semi) : line).trim();
            long size;
            try {
                size = Long.parseLong(sizeText, 16);
            } catch (NumberFormatException e) {
                throw new Exception("HTTP chunked 长度无效: " + line);
            }
            if (size == 0) {
                // trailer 头直到空行
                while (true) {
                    String trailer = readLine(in);
                    if (trailer.isEmpty()) {
                        break;
                    }
                }
                break;
            }
            if (out.size() + size > maxBytes) {
                throw new Exception("响应超过大小上限 " + maxBytes + " 字节");
            }
            byte[] chunk = readExactly(in, (int) size);
            out.write(chunk, 0, chunk.length);
            readExactly(in, 2); // CRLF
        }
        return out.toByteArray();
    }

    private static byte[] readUntilEof(InputStream in, int maxBytes)
            throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        while ((n = in.read(buf)) >= 0) {
            if (out.size() + n > maxBytes) {
                throw new Exception("响应超过大小上限 " + maxBytes + " 字节");
            }
            out.write(buf, 0, n);
        }
        return out.toByteArray();
    }

    // ---------- 字节级读取小工具（不预读，避免吞掉 TLS/WS 后续字节） ----------

    static byte[] readExactly(InputStream in, int n) throws IOException {
        byte[] out = new byte[n];
        int off = 0;
        while (off < n) {
            int r = in.read(out, off, n - off);
            if (r < 0) {
                throw new EOFException("连接提前关闭（期望 " + n
                        + " 字节，已读 " + off + "）");
            }
            off += r;
        }
        return out;
    }

    /** 逐字节读到 \r\n\r\n，返回不含结尾空行的头块文本。 */
    static String readHeaderBlock(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        int matched = 0;
        byte[] terminator = new byte[]{'\r', '\n', '\r', '\n'};
        while (true) {
            int b = in.read();
            if (b < 0) {
                throw new EOFException("连接提前关闭（读响应头时）");
            }
            out.write(b);
            if (out.size() > 65536) {
                throw new IOException("响应头过大");
            }
            if (b == terminator[matched]) {
                matched++;
                if (matched == 4) {
                    break;
                }
            } else {
                matched = b == '\r' ? 1 : 0;
            }
        }
        byte[] raw = out.toByteArray();
        return new String(raw, 0, raw.length - 4, StandardCharsets.UTF_8);
    }

    static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        while (true) {
            int b = in.read();
            if (b < 0) {
                throw new EOFException("连接提前关闭（读行时）");
            }
            if (b == '\n') {
                break;
            }
            if (b != '\r') {
                out.write(b);
            }
            if (out.size() > 65536) {
                throw new IOException("行过长");
            }
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    static int parseStatusLine(String line) throws Exception {
        // HTTP/1.1 200 OK
        String[] parts = line.trim().split("\\s+", 3);
        if (parts.length < 2 || !parts[0].startsWith("HTTP/")) {
            throw new Exception("HTTP 响应状态行无效: " + line);
        }
        try {
            return Integer.parseInt(parts[1]);
        } catch (NumberFormatException e) {
            throw new Exception("HTTP 响应状态码无效: " + line);
        }
    }
}
