"""Muse 原生协议 Python 最小实现（spike）。

协议事实参考叠号 multi-agent-account-manager（Apache-2.0）的
src-tauri/src/protocol_muse.rs，本文件为独立重写，未复制其代码。
不含任何真实凭据；联网函数需调用方传入 cookie_header。
"""
from __future__ import annotations

import json
import secrets
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass, field
from typing import Any, Iterable, Optional

MUSE_ORIGIN = "https://muse.ai"
DEFAULT_NOISE_WS = "wss://hatch.metaaivm.com/v1/noise"
NOISE_PATTERN = b"Noise_XX_25519_AESGCM_SHA256"
MAX_NOISE_CHUNK = 60_000
SERVICE_DAEMON = 0
SERVICE_SENTINEL = 1


# ---------- protobuf 手写编解码（仅 varint / length-delimited / 32/64 位跳过） ----------
def _varint(v: int) -> bytes:
    if v < 0:
        raise ValueError("varint 不能为负")
    out = bytearray()
    while v > 0x7F:
        out.append((v & 0x7F) | 0x80)
        v >>= 7
    out.append(v)
    return bytes(out)


class PbWriter:
    def __init__(self) -> None:
        self._buf = bytearray()

    def uint(self, field_no: int, v: int) -> "PbWriter":
        self._buf += _varint((field_no << 3) | 0) + _varint(v)
        return self

    def bool(self, field_no: int, v: bool) -> "PbWriter":
        return self.uint(field_no, 1 if v else 0)

    def bytes(self, field_no: int, v: bytes) -> "PbWriter":
        self._buf += _varint((field_no << 3) | 2) + _varint(len(v)) + v
        return self

    def string(self, field_no: int, v: str) -> "PbWriter":
        return self.bytes(field_no, v.encode())

    def finish(self) -> bytes:
        return bytes(self._buf)


@dataclass
class PbField:
    field: int
    int_value: Optional[int] = None
    bytes_value: Optional[bytes] = None


def pb_decode(buf: bytes) -> list[PbField]:
    out: list[PbField] = []
    pos = 0

    def read_varint() -> int:
        nonlocal pos
        res = shift = 0
        while True:
            if pos >= len(buf):
                raise ValueError("pb: truncated varint")
            b = buf[pos]
            pos += 1
            res |= (b & 0x7F) << shift
            if not (b & 0x80):
                return res
            shift += 7
            if shift > 63:
                raise ValueError("pb: varint overflow")

    while pos < len(buf):
        key = read_varint()
        field_no, wire = key >> 3, key & 7
        if field_no == 0:
            raise ValueError("pb: field 0")
        if wire == 0:
            out.append(PbField(field_no, int_value=read_varint()))
        elif wire == 2:
            n = read_varint()
            if pos + n > len(buf):
                raise ValueError("pb: truncated bytes")
            out.append(PbField(field_no, bytes_value=buf[pos:pos + n]))
            pos += n
        elif wire == 1:
            pos = min(pos + 8, len(buf))
        elif wire == 5:
            pos = min(pos + 4, len(buf))
        else:
            raise ValueError(f"pb: unsupported wire {wire}")
    return out


def pb_get(fields: Iterable[PbField], n: int) -> Optional[PbField]:
    return next((f for f in fields if f.field == n), None)


# ---------- Noise 帧：chunk -> service_req -> service_frame -> app ----------
def build_app_request(verb: str, path: str, body: bytes = b"") -> bytes:
    app = PbWriter().string(1, verb).string(2, path)
    app = app.bytes(3, PbWriter().string(1, "Accept-Encoding").string(2, "identity").finish())
    if verb != "GET" or body:
        app = app.bytes(3, PbWriter().string(1, "content-type")
                        .string(2, "application/json").finish())
    if body:
        app = app.bytes(4, body)
    return app.bool(5, True).finish()


def build_service_request(stream_id: int, service: int, verb: str, path: str,
                          body: bytes = b"") -> bytes:
    frame = (PbWriter().uint(1, stream_id)
             .bytes(2, build_app_request(verb, path, body)).finish())
    w = PbWriter()
    if service != 0:  # daemon=0 时省略 field 1，与叠号一致
        w = w.uint(1, service)
    return w.bytes(2, frame).finish()


def chunk_service_request(service_req: bytes, chunk_id: Optional[int] = None,
                          max_chunk: int = MAX_NOISE_CHUNK) -> list[bytes]:
    """切成明文 chunk 帧（加密前）。chunk_id 为随机 u64。"""
    if chunk_id is None:
        chunk_id = secrets.randbits(64)
    total = max(1, (len(service_req) + max_chunk - 1) // max_chunk)
    return [
        PbWriter().uint(1, chunk_id).uint(2, i).uint(3, total)
        .bytes(4, service_req[i * max_chunk:(i + 1) * max_chunk]).finish()
        for i in range(total)
    ]


@dataclass
class StreamEvent:
    kind: str  # response | body_chunk | reset
    stream_id: int
    status: int = 200
    body: bytes = b""
    end_body: bool = False
    code: int = 0
    reason: str = ""


class ChunkAssembler:
    """按 chunk_id 重组分片；完整后返回 service 响应明文。"""

    def __init__(self) -> None:
        self._parts: dict[int, dict[int, bytes]] = {}

    def feed_plain_frame(self, plain: bytes) -> Optional[bytes]:
        nf = pb_decode(plain)
        chunk_id = (pb_get(nf, 1).int_value if pb_get(nf, 1) else 0) or 0
        idx = (pb_get(nf, 2).int_value if pb_get(nf, 2) else 0) or 0
        total = (pb_get(nf, 3).int_value if pb_get(nf, 3) else 1) or 1
        part = (pb_get(nf, 4).bytes_value if pb_get(nf, 4) else b"") or b""
        if total <= 1:
            return part
        entry = self._parts.setdefault(chunk_id, {})
        entry[idx] = part
        if len(entry) < total:
            return None
        del self._parts[chunk_id]
        return b"".join(entry.get(i, b"") for i in range(total))


def parse_service_response(whole: bytes) -> Optional[StreamEvent]:
    sr = pb_decode(whole)
    sf_field = pb_get(sr, 1)
    if not sf_field or sf_field.bytes_value is None:
        return None
    sf = pb_decode(sf_field.bytes_value)
    stream_id = (pb_get(sf, 1).int_value if pb_get(sf, 1) else 0) or 0
    if (r := pb_get(sf, 3)) and r.bytes_value is not None:
        rf = pb_decode(r.bytes_value)
        return StreamEvent(
            "response", stream_id,
            status=(pb_get(rf, 1).int_value if pb_get(rf, 1) else 200) or 200,
            body=(pb_get(rf, 3).bytes_value if pb_get(rf, 3) else b"") or b"",
            end_body=bool(pb_get(rf, 4) and pb_get(rf, 4).int_value),
        )
    if (bc := pb_get(sf, 4)) and bc.bytes_value is not None:
        bf = pb_decode(bc.bytes_value)
        return StreamEvent(
            "body_chunk", stream_id,
            body=(pb_get(bf, 1).bytes_value if pb_get(bf, 1) else b"") or b"",
            end_body=bool(pb_get(bf, 2) and pb_get(bf, 2).int_value),
        )
    if (rst := pb_get(sf, 5)) and rst.bytes_value is not None:
        rf = pb_decode(rst.bytes_value)
        return StreamEvent(
            "reset", stream_id,
            code=(pb_get(rf, 1).int_value if pb_get(rf, 1) else 0) or 0,
            reason=((pb_get(rf, 2).bytes_value if pb_get(rf, 2) else b"") or b"")
            .decode(errors="replace"),
        )
    return None


# ---------- 网关凭据（HTTP，cookie 鉴权） ----------
def muse_headers(cookie_header: str) -> dict[str, str]:
    return {
        "Cookie": cookie_header,
        "Origin": MUSE_ORIGIN,
        "Referer": MUSE_ORIGIN + "/",
        "Accept": "application/json",
        "Content-Type": "application/json",
        "sec-ch-ua": '"Chromium";v="136", "Google Chrome";v="136", "Not.A/Brand";v="99"',
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"macOS"',
        "sec-fetch-site": "same-origin",
        "sec-fetch-mode": "cors",
        "sec-fetch-dest": "empty",
    }


def resolve_noise_ws_url(gateway_url: str) -> str:
    """gatewayUrl 归一为 wss://<host>/v1/noise；非官方域回退默认网关。"""
    t = (gateway_url or "").strip()
    if t.startswith(("wss://", "ws://")):
        normalized = t
    elif t.startswith("https://"):
        normalized = "wss://" + t[len("https://"):]
    elif t.startswith("http://"):
        normalized = "ws://" + t[len("http://"):]
    elif "." in t:
        normalized = "wss://" + t
    else:
        return DEFAULT_NOISE_WS
    p = urllib.parse.urlparse(normalized)
    host = (p.hostname or "").lower()
    if host == "hatch.metaaivm.com" or host.endswith(
            (".metaaivm.com", ".muse.ai", ".meta.ai")):
        return urllib.parse.urlunparse(
            (p.scheme, p.netloc, "/v1/noise", "", "", ""))
    return DEFAULT_NOISE_WS


@dataclass
class GatewayCreds:
    vm_id: str
    gateway_url: str
    auth_token: str
    notary_token: Optional[str] = None

    def ws_url(self, request_id: Optional[str] = None) -> str:
        base = resolve_noise_ws_url(self.gateway_url)
        q = {"vm_id": self.vm_id, "auth_token": self.auth_token,
             "app_id": "hatch-web",
             "request_id": request_id or str(uuid.uuid4())}
        if self.notary_token:
            q["notary_token"] = self.notary_token
        return base + "?" + urllib.parse.urlencode(q)


class NeedsAuth(Exception):
    pass


class ProtocolFallback(Exception):
    """对应叠号 FallbackWebView：协议路走不通，应回退网页版。"""


def _post_json(url: str, cookie_header: str, body: dict,
               timeout: float = 15, opener=None) -> tuple[int, Any]:
    req = urllib.request.Request(
        url, data=json.dumps(body).encode(), method="POST",
        headers=muse_headers(cookie_header))
    open_fn = opener.open if opener is not None else urllib.request.urlopen
    try:
        with open_fn(req, timeout=timeout) as r:
            raw = r.read().decode(errors="replace")
            return r.status, (json.loads(raw) if raw.strip() else {})
    except urllib.error.HTTPError as e:  # type: ignore[attr-defined]
        raw = e.read().decode(errors="replace")
        try:
            return e.code, json.loads(raw)
        except ValueError:
            return e.code, raw


def auth_check(cookie_header: str, opener=None) -> bool:
    if not cookie_header.strip():
        raise NeedsAuth("缺少 Muse 登录 Cookie")
    status, body = _post_json(f"{MUSE_ORIGIN}/api/auth/check",
                              cookie_header, {}, opener=opener)
    if status in (401, 403):
        raise NeedsAuth("Muse 登录已过期或被风控拦截")
    return isinstance(body, dict) and body.get("ok") is True


def fetch_gateway_creds(cookie_header: str, opener=None,
                        rounds: int = 14, sleep=lambda s: None) -> GatewayCreds:
    """wake + lease-vm 轮询 → hatch/token → noise-notary-token（可缺省）。

    与叠号一致：50 秒预算内每 3 轮 wake 一次，vmType 依次试
    standard / hatch_vm，status=assigned 且 gatewayUrl/vmId 非空才算租到；
    notary 以 delegation. 开头表示机密 VM，需回退网页端。
    sleep 可注入，默认不真睡（spike/测试友好），生产传 time.sleep。
    """
    leased = None
    for rnd in range(rounds):
        if rnd % 3 == 0:
            try:
                _post_json(f"{MUSE_ORIGIN}/api/hatch/vm/wake", cookie_header,
                           {"retry_count": rnd}, timeout=4, opener=opener)
            except Exception:
                pass
        for vm_type in ("standard", "hatch_vm"):
            status, v = _post_json(f"{MUSE_ORIGIN}/api/hatch/lease-vm",
                                   cookie_header, {"vmType": vm_type},
                                   opener=opener)
            if status in (401, 403):
                raise NeedsAuth("Muse 登录已过期")
            if not (200 <= status < 300) or not isinstance(v, dict):
                continue
            gw, vm_name = v.get("gatewayUrl") or "", v.get("vmName") or ""
            vm_id = v.get("vmId") or vm_name
            if v.get("status") == "assigned" and gw and vm_id:
                leased = (vm_id, vm_name or vm_id, gw)
                break
            if str(v.get("status", "")).lower() in (
                    "error", "failed", "disconnected", "suspended",
                    "banned", "denied", "disabled"):
                raise ProtocolFallback(f"Muse VM 状态异常 ({v.get('status')})")
        if leased:
            break
        sleep(1.8)
    if not leased:
        raise ProtocolFallback("Muse VM 暂未分配")
    vm_id, vm_name, gateway_url = leased

    status, tok = _post_json(f"{MUSE_ORIGIN}/api/hatch/token", cookie_header,
                             {"vmAddress": gateway_url, "vmName": vm_name},
                             timeout=30, opener=opener)
    if status in (401, 403):
        raise NeedsAuth("Muse 登录已过期或触发风控")
    if not (200 <= status < 300) or not isinstance(tok, dict) \
            or not tok.get("token"):
        raise ProtocolFallback(f"Muse 获取 token 失败: HTTP {status}")
    notary = tok.get("notary_token")
    if not notary:
        try:
            _, nv = _post_json(f"{MUSE_ORIGIN}/api/hatch/noise-notary-token",
                               cookie_header, {"vmName": vm_name},
                               opener=opener)
            if isinstance(nv, dict):
                notary = nv.get("notaryToken") or nv.get("notary_token")
        except Exception:
            notary = None
    if isinstance(notary, str) and notary.startswith("delegation."):
        raise ProtocolFallback("机密 VM (CVM) 需网页端证明")
    return GatewayCreds(vm_id, gateway_url, tok["token"], notary)


# ---------- Noise XX 传输（noiseprotocol，可选依赖） ----------
class NoiseTransport:
    """XX 握手三段：initiator 发空 payload msg1，读 msg2，发 msg3。

    叠号用 snow 的 stateless transport + 显式 nonce（收发各从 0 递增）；
    noiseprotocol 内部顺序 nonce 与之等价，前提是 WS 有序不丢帧。
    msg2 payload 含 b"confidential" 表示机密 VM，需回退网页端。
    """

    def __init__(self, private_key: Optional[bytes] = None) -> None:
        try:
            from noise.connection import Keypair, NoiseConnection
        except ImportError as e:  # pragma: no cover
            raise RuntimeError(
                "需要 noiseprotocol：pip install noiseprotocol") from e
        self._conn = NoiseConnection.from_name(NOISE_PATTERN)
        self._conn.set_as_initiator()
        self._conn.set_keypair_from_private_bytes(
            Keypair.STATIC, private_key or secrets.token_bytes(32))
        self._conn.start_handshake()

    def handshake_msg1(self) -> bytes:
        return bytes(self._conn.write_message())

    def handshake_finish(self, msg2: bytes) -> bytes:
        payload2 = bytes(self._conn.read_message(msg2))
        if b"confidential" in payload2:
            raise ProtocolFallback("Muse CVM 机密实例需走网页端")
        return bytes(self._conn.write_message())

    def encrypt(self, plain: bytes) -> bytes:
        return bytes(self._conn.encrypt(plain))

    def decrypt(self, cipher: bytes) -> bytes:
        return bytes(self._conn.decrypt(cipher))


# ---------- chat 请求构造 ----------
def subscribe_body(session_id: Optional[str] = None) -> bytes:
    body: dict[str, Any] = {"delta_stream": True}
    if session_id:
        body["session_id"] = session_id
    return json.dumps(body).encode()


def chat_stream_body(prompt: str, session_id: Optional[str] = None,
                     node_id: Optional[str] = None,
                     items: Optional[list] = None) -> tuple[bytes, str]:
    node_id = node_id or str(uuid.uuid4())
    all_items = list(items or [])
    if prompt.strip() or not all_items:
        all_items.append({"type": "text", "text": prompt})
    body: dict[str, Any] = {"items": all_items, "node_id": node_id,
                            "capabilities": ["delta_stream"]}
    if session_id:
        body["session_id"] = session_id
    return json.dumps(body).encode(), node_id


def history_path(session_id: Optional[str] = None, limit: int = 50) -> str:
    if session_id:
        q = urllib.parse.urlencode(
            {"limit": str(limit), "session_id": session_id})
        return f"/chat/history?{q}"
    return f"/chat/history?limit={limit}"


# ---------- 流式事件解析 ----------
@dataclass
class ChatEvent:
    name: str
    payload: dict
    text_delta: str = ""
    activity_code: str = ""
    tool: Optional[dict] = None
    done: bool = False
    raw: dict = field(default_factory=dict)


def _event_name(ev: dict) -> str:
    return str(ev.get("event") or ev.get("event_name") or "")


def parse_event_line(line: str) -> Optional[ChatEvent]:
    """解析 subscribe 流的一行 JSON（可带 data: 前缀）。

    已知事件：delta.message_start / delta.text_append / delta.presentation /
    delta.message_done / message.assistant / agent.status，及 approval.* /
    permission.* 审批事件。工具活动以 activity_code=tool_use/running_tool
    及 payload 内的 tool_use/tool_call 块出现（服务端在 VM 内执行，
    不是回给客户端执行的 function calling）。
    """
    s = line.strip()
    if s.startswith("data:"):
        s = s[5:].strip()
    if not s:
        return None
    try:
        ev = json.loads(s)
    except ValueError:
        return None
    if not isinstance(ev, dict):
        return None
    payload = ev.get("payload") if isinstance(ev.get("payload"), dict) else ev
    name = _event_name(ev)
    text = ""
    if name == "delta.text_append":
        text = str(payload.get("text") or payload.get("delta")
                   or ev.get("text") or "")
    elif name in ("delta.message_done", "message.assistant", "delta.presentation"):
        text = str(payload.get("display_text") or payload.get("content")
                   or ev.get("display_text") or "")
    activity = str(payload.get("activity_code") or payload.get("status")
                   or payload.get("activity") or "").lower()
    tool = None
    for key in ("tool_use", "tool_call", "tool"):
        if isinstance(payload.get(key), dict):
            tool = payload[key]
            break
    if tool is None and activity in ("tool_use", "tool_call", "running_tool"):
        tool = {"name": payload.get("tool_name") or payload.get("name") or "",
                "activity_code": activity}
    return ChatEvent(name=name, payload=payload, text_delta=text,
                     activity_code=activity, tool=tool,
                     done=name in ("delta.message_done", "message.assistant"),
                     raw=ev)


class LineBuffer:
    """stream body 字节 → JSON 行（处理粘包/半包与 data: 前缀）。"""

    def __init__(self) -> None:
        self._buf = bytearray()

    def feed(self, data: bytes, end_body: bool = False) -> list[str]:
        self._buf += data
        lines: list[str] = []
        while (i := self._buf.find(b"\n")) >= 0:
            raw = bytes(self._buf[:i + 1])
            del self._buf[:i + 1]
            s = raw.decode(errors="replace").strip()
            if s:
                lines.append(s)
        if end_body and self._buf:
            s = bytes(self._buf).decode(errors="replace").strip()
            self._buf.clear()
            if s:
                lines.append(s)
        elif self._buf:
            s = bytes(self._buf).decode(errors="replace").strip()
            if s.endswith("}"):
                try:
                    json.loads(s[5:].strip() if s.startswith("data:") else s)
                    lines.append(s)
                    self._buf.clear()
                except ValueError:
                    pass
        return lines
