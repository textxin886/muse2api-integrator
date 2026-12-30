package com.muse2api.workbench.local;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;

/**
 * WebSocket 客户端自研实现（RFC 6455），over SSLSocket / Socket。
 *
 * 覆盖：升级握手（含 Sec-WebSocket-Accept 校验）、客户端帧 mask、
 * 125/126/127 三档长度、收帧分片重组（continuation）、ping→pong、
 * close 应答。发送单帧不分片（Noise chunk 已按 60KB 切，单帧足够）。
 * 连接经 ProxyNet.connectTcp，代理失败绝不直连。
 */
final class WsClient {
    static final int OP_CONTINUATION = 0x0;
    static final int OP_TEXT = 0x1;
    static final int OP_BINARY = 0x2;
    static final int OP_CLOSE = 0x8;
    static final int OP_PING = 0x9;
    static final int OP_PONG = 0xA;

    private static final int MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

    private final Socket socket;
    private final InputStream in;
    private final OutputStream out;
    private final Object sendLock = new Object();
    private volatile boolean closed;

    private WsClient(Socket socket) throws IOException {
        this.socket = socket;
        this.in = socket.getInputStream();
        this.out = socket.getOutputStream();
    }

    static final class Message {
        final int opcode; // OP_TEXT / OP_BINARY
        final byte[] data;

        Message(int opcode, byte[] data) {
            this.opcode = opcode;
            this.data = data;
        }
    }

    static WsClient connect(String url, ProxyNet.Proxy proxy, int timeoutMs)
            throws Exception {
        URI uri = new URI(url);
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
        boolean tls;
        if (scheme.equals("wss")) {
            tls = true;
        } else if (scheme.equals("ws")) {
            tls = false;
        } else {
            throw new Exception("不支持的 WebSocket 协议: " + url);
        }
        String host = uri.getHost();
        if (host == null || host.isEmpty()) {
            throw new Exception("WebSocket URL 缺少主机: " + url);
        }
        int port = uri.getPort() >= 0 ? uri.getPort() : (tls ? 443 : 80);
        String path = uri.getRawPath();
        if (path == null || path.isEmpty()) {
            path = "/";
        }
        if (uri.getRawQuery() != null) {
            path += "?" + uri.getRawQuery();
        }
        Socket sock = ProxyNet.connectTcp(host, port, proxy, timeoutMs);
        try {
            Socket conn = tls ? ProxyNet.wrapTls(sock, host, port, timeoutMs) : sock;
            String key = Base64.getEncoder().encodeToString(Noise.randomBytes(16));
            StringBuilder sb = new StringBuilder();
            sb.append("GET ").append(path).append(" HTTP/1.1\r\n");
            sb.append("Host: ").append(ProxyNet.hostHeader(host, port, tls))
                    .append("\r\n");
            sb.append("Upgrade: websocket\r\n");
            sb.append("Connection: Upgrade\r\n");
            sb.append("Sec-WebSocket-Key: ").append(key).append("\r\n");
            sb.append("Sec-WebSocket-Version: 13\r\n");
            sb.append("\r\n");
            OutputStream rawOut = conn.getOutputStream();
            rawOut.write(sb.toString().getBytes(StandardCharsets.UTF_8));
            rawOut.flush();
            String head = ProxyNet.readHeaderBlock(conn.getInputStream());
            String[] lines = head.split("\r\n");
            int status = ProxyNet.parseStatusLine(lines[0]);
            if (status != 101) {
                throw new Exception("WebSocket 握手失败: " + lines[0]);
            }
            String accept = null;
            for (int i = 1; i < lines.length; i++) {
                int colon = lines[i].indexOf(':');
                if (colon > 0 && lines[i].substring(0, colon).trim()
                        .equalsIgnoreCase("sec-websocket-accept")) {
                    accept = lines[i].substring(colon + 1).trim();
                }
            }
            String expected = Base64.getEncoder().encodeToString(
                    MessageDigest.getInstance("SHA-1").digest(
                            (key + WS_GUID).getBytes(StandardCharsets.UTF_8)));
            if (accept == null || !accept.equals(expected)) {
                throw new Exception("WebSocket 握手 Accept 校验失败");
            }
            return new WsClient(conn);
        } catch (Exception e) {
            try {
                sock.close();
            } catch (IOException ignored) {
            }
            throw e;
        }
    }

    void setReadTimeout(int timeoutMs) throws IOException {
        socket.setSoTimeout(timeoutMs);
    }

    boolean isClosed() {
        return closed;
    }

    void sendBinary(byte[] data) throws IOException {
        sendFrame(OP_BINARY, data);
    }

    void sendPing() throws IOException {
        sendFrame(OP_PING, new byte[0]);
    }

    private void sendFrame(int opcode, byte[] payload) throws IOException {
        byte[] frame = encodeFrame(true, opcode, payload, Noise.randomBytes(4));
        synchronized (sendLock) {
            out.write(frame);
            out.flush();
        }
    }

    /**
     * 读一条完整消息（自动重组分片、应答 ping）。
     * 对端 close 时抛 IOException；socket 读超时抛 SocketTimeoutException，
     * 调用方据此做静默期判定（分片中途超时会丢已收分片——服务端帧间隔
     * 远小于超时，实际不发生；超时只在完全静默时触发）。
     */
    Message readMessage() throws IOException {
        ByteArrayOutputStream assembled = null;
        int assembledOpcode = -1;
        while (true) {
            Frame frame = readFrame(in);
            if (frame.opcode == OP_PING) {
                sendFrame(OP_PONG, frame.payload);
                continue;
            }
            if (frame.opcode == OP_PONG) {
                continue;
            }
            if (frame.opcode == OP_CLOSE) {
                closed = true;
                try {
                    sendFrame(OP_CLOSE, frame.payload);
                } catch (IOException ignored) {
                }
                throw new IOException("WebSocket 对端关闭连接");
            }
            if (frame.opcode == OP_TEXT || frame.opcode == OP_BINARY) {
                if (frame.fin) {
                    return new Message(frame.opcode, frame.payload);
                }
                assembled = new ByteArrayOutputStream();
                assembled.write(frame.payload, 0, frame.payload.length);
                assembledOpcode = frame.opcode;
            } else if (frame.opcode == OP_CONTINUATION) {
                if (assembled == null) {
                    throw new IOException("WebSocket continuation 帧无起始帧");
                }
                assembled.write(frame.payload, 0, frame.payload.length);
                if (assembled.size() > MAX_MESSAGE_BYTES) {
                    throw new IOException("WebSocket 消息过大");
                }
                if (frame.fin) {
                    return new Message(assembledOpcode, assembled.toByteArray());
                }
            } else {
                throw new IOException("WebSocket 未知 opcode: " + frame.opcode);
            }
        }
    }

    void close() {
        if (closed) {
            try {
                socket.close();
            } catch (IOException ignored) {
            }
            return;
        }
        closed = true;
        try {
            sendFrame(OP_CLOSE, new byte[0]);
        } catch (IOException ignored) {
        }
        try {
            socket.close();
        } catch (IOException ignored) {
        }
    }

    // ---------- 帧编解码（静态方法供自测） ----------

    static final class Frame {
        boolean fin;
        int opcode;
        byte[] payload;
    }

    /** maskKey 为 null 时不 mask（服务端→客户端方向；自测用）。 */
    static byte[] encodeFrame(boolean fin, int opcode, byte[] payload,
                              byte[] maskKey) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write((fin ? 0x80 : 0x00) | (opcode & 0x0F));
        int maskBit = maskKey == null ? 0x00 : 0x80;
        long len = payload.length;
        if (len < 126) {
            out.write(maskBit | (int) len);
        } else if (len <= 0xFFFF) {
            out.write(maskBit | 126);
            out.write((int) (len >>> 8) & 0xFF);
            out.write((int) len & 0xFF);
        } else {
            out.write(maskBit | 127);
            for (int i = 7; i >= 0; i--) {
                out.write((int) (len >>> (8 * i)) & 0xFF);
            }
        }
        if (maskKey != null) {
            out.write(maskKey, 0, 4);
            for (int i = 0; i < payload.length; i++) {
                out.write(payload[i] ^ maskKey[i % 4]);
            }
        } else {
            out.write(payload, 0, payload.length);
        }
        return out.toByteArray();
    }

    static Frame readFrame(InputStream in) throws IOException {
        byte[] head = ProxyNet.readExactly(in, 2);
        Frame frame = new Frame();
        frame.fin = (head[0] & 0x80) != 0;
        frame.opcode = head[0] & 0x0F;
        boolean masked = (head[1] & 0x80) != 0;
        long len = head[1] & 0x7F;
        if (len == 126) {
            byte[] ext = ProxyNet.readExactly(in, 2);
            len = ((long) (ext[0] & 0xFF) << 8) | (ext[1] & 0xFF);
        } else if (len == 127) {
            byte[] ext = ProxyNet.readExactly(in, 8);
            len = 0;
            for (int i = 0; i < 8; i++) {
                len = (len << 8) | (ext[i] & 0xFF);
            }
        }
        if (len < 0 || len > MAX_MESSAGE_BYTES) {
            throw new IOException("WebSocket 帧过大: " + len);
        }
        byte[] maskKey = masked ? ProxyNet.readExactly(in, 4) : null;
        byte[] payload = ProxyNet.readExactly(in, (int) len);
        if (maskKey != null) {
            for (int i = 0; i < payload.length; i++) {
                payload[i] = (byte) (payload[i] ^ maskKey[i % 4]);
            }
        }
        frame.payload = payload;
        return frame;
    }
}
