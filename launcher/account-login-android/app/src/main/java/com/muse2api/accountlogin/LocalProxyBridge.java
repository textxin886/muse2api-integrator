package com.muse2api.accountlogin;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * 本地代理桥：WebView 的 ProxyController 规则带不了账密（Chromium 限制，
 * exe 版同样只能给无账密代理传 --proxy-server）。带账密的上游代理先在本机
 * 127.0.0.1 起一个无账密 HTTP CONNECT 桥，WebView 指到桥，桥再经
 * UpstreamConnector 带账密连上游 S5/HTTP 代理。桥只绑回环、随每号启停，
 * 不对局域网开放。
 */
final class LocalProxyBridge {
    private final ProxySpec upstream;
    private ServerSocket server;
    private Thread acceptThread;
    private volatile boolean running;

    LocalProxyBridge(ProxySpec upstream) {
        this.upstream = upstream;
    }

    /** 启动并返回桥端口。 */
    synchronized int start() throws IOException {
        server = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
        running = true;
        acceptThread = new Thread(this::acceptLoop, "proxy-bridge");
        acceptThread.setDaemon(true);
        acceptThread.start();
        return server.getLocalPort();
    }

    synchronized void stop() {
        running = false;
        if (server != null) {
            try { server.close(); } catch (IOException ignored) {}
            server = null;
        }
    }

    private void acceptLoop() {
        while (running) {
            try {
                Socket client = server.accept();
                Thread t = new Thread(() -> handle(client), "proxy-bridge-conn");
                t.setDaemon(true);
                t.start();
            } catch (IOException e) {
                if (running) {
                    // 单连接失败不拖垮桥；accept 持续失败时稍等避免忙转
                    try { Thread.sleep(200); } catch (InterruptedException ignored) {}
                }
            }
        }
    }

    private void handle(Socket client) {
        Socket remote = null;
        try {
            client.setSoTimeout(30_000);
            InputStream cin = client.getInputStream();
            String requestLine = UpstreamConnector.readLine(cin);
            if (requestLine == null) return;
            // 读完请求头，留 Host 备用
            String hostHeader = null;
            String line;
            while ((line = UpstreamConnector.readLine(cin)) != null && !line.isEmpty()) {
                if (line.toLowerCase(Locale.ROOT).startsWith("host:")) {
                    hostHeader = line.substring(5).trim();
                }
            }
            String[] parts = requestLine.split(" ", 3);
            if (parts.length < 2) return;
            String method = parts[0].toUpperCase(Locale.ROOT);
            String target = parts[1];

            String targetHost;
            int targetPort;
            boolean connect = "CONNECT".equals(method);
            if (connect) {
                int colon = target.lastIndexOf(':');
                if (colon <= 0) return;
                targetHost = stripBrackets(target.substring(0, colon));
                targetPort = Integer.parseInt(target.substring(colon + 1));
            } else {
                // 明文 HTTP 绝对 URI：http://host[:port]/path
                String authority = target;
                int schemeEnd = authority.indexOf("://");
                if (schemeEnd >= 0) authority = authority.substring(schemeEnd + 3);
                int slash = authority.indexOf('/');
                if (slash >= 0) authority = authority.substring(0, slash);
                int at = authority.lastIndexOf('@');
                if (at >= 0) authority = authority.substring(at + 1);
                int colon = authority.lastIndexOf(':');
                if (colon > 0 && authority.indexOf(':') == colon) {
                    targetHost = stripBrackets(authority.substring(0, colon));
                    targetPort = Integer.parseInt(authority.substring(colon + 1));
                } else {
                    targetHost = stripBrackets(
                            authority.isEmpty() && hostHeader != null ? hostHeader : authority);
                    targetPort = 80;
                }
                if (targetHost.isEmpty()) return;
            }

            remote = UpstreamConnector.connect(upstream, targetHost, targetPort, 15_000);
            client.setSoTimeout(0);
            OutputStream cout = client.getOutputStream();
            if (connect) {
                cout.write("HTTP/1.1 200 Connection Established\r\n\r\n"
                        .getBytes(StandardCharsets.UTF_8));
                cout.flush();
            } else {
                // 把原始请求行转发（绝对 URI 形式源站可接受），头已消费只补 Host
                OutputStream rout = remote.getOutputStream();
                rout.write((requestLine + "\r\nHost: " + targetHost + "\r\n"
                        + "Connection: close\r\n\r\n").getBytes(StandardCharsets.UTF_8));
                rout.flush();
            }
            relay(client, remote);
        } catch (Exception ignored) {
            // 连接级失败直接断开，WebView 会自行报错/重试；不记日志避免刷屏与泄漏
        } finally {
            closeQuietly(client);
            closeQuietly(remote);
        }
    }

    private static void relay(Socket a, Socket b) {
        Thread t = new Thread(() -> pump(a, b), "proxy-bridge-pump");
        t.setDaemon(true);
        t.start();
        pump(b, a);
    }

    private static void pump(Socket from, Socket to) {
        try {
            InputStream in = from.getInputStream();
            OutputStream out = to.getOutputStream();
            byte[] buf = new byte[16 * 1024];
            int n;
            while ((n = in.read(buf)) >= 0) {
                out.write(buf, 0, n);
                out.flush();
            }
        } catch (IOException ignored) {
        } finally {
            try { to.shutdownOutput(); } catch (IOException ignored) {}
            closeQuietly(from);
            closeQuietly(to);
        }
    }

    private static String stripBrackets(String host) {
        return host.startsWith("[") && host.endsWith("]")
                ? host.substring(1, host.length() - 1) : host;
    }

    private static void closeQuietly(Socket s) {
        if (s != null) {
            try { s.close(); } catch (IOException ignored) {}
        }
    }
}
