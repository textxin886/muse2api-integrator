package com.muse2api.accountlogin;

import android.util.Base64;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;

import javax.net.ssl.SSLSocketFactory;

/**
 * 经上游代理（S5/HTTP，含账密）建到目标的隧道连接。
 * - SOCKS5：用户名/密码子协商（RFC1929），目标用域名 ATYP 交代理远端解析，不泄漏本地 DNS。
 * - HTTP(S)：CONNECT 隧道，带 Proxy-Authorization Basic；https 代理先 TLS 到代理本身。
 * 代理测试与本地桥（LocalProxyBridge）共用这一份实现。
 */
final class UpstreamConnector {

    /** 建隧道成功返回已连通目标的 Socket，调用方负责关闭。 */
    static Socket connect(ProxySpec proxy, String targetHost, int targetPort,
                          int timeoutMs) throws IOException {
        Socket socket = new Socket();
        socket.connect(new InetSocketAddress(proxy.host, proxy.port), timeoutMs);
        socket.setSoTimeout(timeoutMs);
        socket.setTcpNoDelay(true);
        try {
            if ("https".equals(proxy.scheme)) {
                socket = ((SSLSocketFactory) SSLSocketFactory.getDefault())
                        .createSocket(socket, proxy.host, proxy.port, true);
                socket.setSoTimeout(timeoutMs);
            }
            if (proxy.isSocks()) {
                socks5Handshake(socket, proxy, targetHost, targetPort);
            } else {
                httpConnect(socket, proxy, targetHost, targetPort);
            }
            socket.setSoTimeout(0);
            return socket;
        } catch (IOException | RuntimeException e) {
            try { socket.close(); } catch (IOException ignored) {}
            throw e instanceof IOException ? (IOException) e : new IOException(e);
        }
    }

    /** 代理测试：经代理连 muse.ai:443，返回耗时 ms；失败抛异常（消息不含密码）。 */
    static long test(ProxySpec proxy, int timeoutMs) throws IOException {
        long start = System.currentTimeMillis();
        Socket s = connect(proxy, "muse.ai", 443, timeoutMs);
        long ms = System.currentTimeMillis() - start;
        try { s.close(); } catch (IOException ignored) {}
        return ms;
    }

    private static void socks5Handshake(Socket socket, ProxySpec proxy,
                                        String targetHost, int targetPort)
            throws IOException {
        InputStream in = socket.getInputStream();
        OutputStream out = socket.getOutputStream();
        // 问候：无认证 + （有账密时）用户名密码
        if (proxy.hasAuth()) {
            out.write(new byte[]{0x05, 0x02, 0x00, 0x02});
        } else {
            out.write(new byte[]{0x05, 0x01, 0x00});
        }
        out.flush();
        int ver = readByte(in, "SOCKS5 代理无响应");
        int method = readByte(in, "SOCKS5 代理无响应");
        if (ver != 0x05) throw new IOException("不是 SOCKS5 代理（协议版本不对）");
        if (method == 0xFF) throw new IOException("SOCKS5 代理拒绝认证方式（检查账密）");
        if (method == 0x02) {
            if (!proxy.hasAuth()) throw new IOException("SOCKS5 代理要求账密但未填写");
            byte[] u = proxy.user.getBytes(StandardCharsets.UTF_8);
            byte[] p = proxy.pass.getBytes(StandardCharsets.UTF_8);
            if (u.length > 255 || p.length > 255)
                throw new IOException("代理账密过长");
            out.write(0x01);
            out.write(u.length); out.write(u);
            out.write(p.length); out.write(p);
            out.flush();
            readByte(in, "SOCKS5 认证无响应");
            int status = readByte(in, "SOCKS5 认证无响应");
            if (status != 0x00) throw new IOException("SOCKS5 代理账密不对");
        } else if (method != 0x00) {
            throw new IOException("SOCKS5 代理要求不支持的认证方式 " + method);
        }
        // CONNECT，ATYP=域名（远端解析）
        byte[] host = targetHost.getBytes(StandardCharsets.UTF_8);
        if (host.length > 255) throw new IOException("目标域名过长");
        out.write(new byte[]{0x05, 0x01, 0x00, 0x03, (byte) host.length});
        out.write(host);
        out.write((targetPort >> 8) & 0xFF);
        out.write(targetPort & 0xFF);
        out.flush();
        int rVer = readByte(in, "SOCKS5 连接无响应");
        int rep = readByte(in, "SOCKS5 连接无响应");
        readByte(in, "SOCKS5 连接无响应"); // RSV
        int atyp = readByte(in, "SOCKS5 连接无响应");
        if (rVer != 0x05) throw new IOException("SOCKS5 响应异常");
        if (rep != 0x00) throw new IOException("SOCKS5 代理连接目标失败（REP=" + rep + "）");
        int skip;
        switch (atyp) {
            case 0x01: skip = 4; break;
            case 0x04: skip = 16; break;
            case 0x03: skip = readByte(in, "SOCKS5 连接无响应"); break;
            default: throw new IOException("SOCKS5 响应地址类型异常");
        }
        skipFully(in, skip + 2); // BND.ADDR + BND.PORT
    }

    private static void httpConnect(Socket socket, ProxySpec proxy,
                                    String targetHost, int targetPort)
            throws IOException {
        InputStream in = socket.getInputStream();
        OutputStream out = socket.getOutputStream();
        StringBuilder req = new StringBuilder();
        req.append("CONNECT ").append(targetHost).append(':').append(targetPort)
                .append(" HTTP/1.1\r\nHost: ").append(targetHost).append(':')
                .append(targetPort).append("\r\n");
        if (proxy.hasAuth()) {
            String cred = Base64.encodeToString(
                    (proxy.user + ":" + proxy.pass).getBytes(StandardCharsets.UTF_8),
                    Base64.NO_WRAP);
            req.append("Proxy-Authorization: Basic ").append(cred).append("\r\n");
        }
        req.append("Proxy-Connection: keep-alive\r\n\r\n");
        out.write(req.toString().getBytes(StandardCharsets.UTF_8));
        out.flush();
        String statusLine = readLine(in);
        if (statusLine == null) throw new IOException("HTTP 代理无响应");
        // 读完响应头
        String line;
        while ((line = readLine(in)) != null && !line.isEmpty()) {
            // 丢弃头字段
        }
        String[] parts = statusLine.split(" ", 3);
        int code = parts.length >= 2 ? parseIntOr(parts[1], 0) : 0;
        if (code == 407) throw new IOException("HTTP 代理账密不对（407）");
        if (code < 200 || code >= 300)
            throw new IOException("HTTP 代理 CONNECT 失败（" + statusLine.trim() + "）");
    }

    private static int parseIntOr(String v, int fallback) {
        try { return Integer.parseInt(v.trim()); }
        catch (NumberFormatException e) { return fallback; }
    }

    private static int readByte(InputStream in, String err) throws IOException {
        int b = in.read();
        if (b < 0) throw new IOException(err);
        return b;
    }

    private static void skipFully(InputStream in, int n) throws IOException {
        byte[] buf = new byte[Math.max(1, n)];
        int done = 0;
        while (done < n) {
            int r = in.read(buf, done, n - done);
            if (r < 0) throw new IOException("SOCKS5 响应不完整");
            done += r;
        }
    }

    /** 读一行（CRLF 或 LF 结尾），不含结尾；EOF 且无数据返回 null。 */
    static String readLine(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder();
        int b;
        boolean any = false;
        while ((b = in.read()) >= 0) {
            any = true;
            if (b == '\n') break;
            if (b != '\r') sb.append((char) b);
            if (sb.length() > 8192) throw new IOException("代理响应头过长");
        }
        return any ? sb.toString() : null;
    }
}
