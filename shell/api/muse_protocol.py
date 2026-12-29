"""Muse 原生协议 Python 最小实现（spike）。

全原创实现。
不含任何真实凭据；联网函数需调用方传入 cookie_header。
"""
from __future__ import annotations

import base64
import json
import re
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
    if service != 0:  # daemon=0 时省略 field 1，按协议约定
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
    """协议路走不通时抛出。"""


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

    按协议约定：50 秒预算内每 3 轮 wake 一次，vmType 依次试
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

    stateless transport + 显式 nonce（收发各从 0 递增）；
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


# ---------- 媒体（生图/生视频） ----------
# 协议事实：Muse 没有专用生图/生视频
# 端点，生成走普通 /chat/stream 对话，由 VM 内 agent 工具产出；成品以多种
# 形态回流：事件 payload 内的结构化媒体块（url/path/variants/media_paths/
# tool result metadata）、display_text 里的 markdown / [image: mime path]
# 方括号标签 / 裸 daemon 路径，以及 /chat/history 本轮条目。daemon 路径
# （workspace/...、/fs/raw/...、/media/raw/...、sandbox://...）需再经
# GET /fs/raw/<rel> 或 POST /fs/read 拉字节；http 直链可能带 media_grant
# 查询参数（自带授权，优先不带 cookie 拉取）。参考图附件：小图内联
# {type:image,data_base64}，大文件先分片 POST /fs/write 到
# workspace/user/files/ 再以 {type:file_ref,path} 引用。
INLINE_IMAGE_SINGLE_MAX = 2 * 1024 * 1024
INLINE_IMAGE_TOTAL_MAX = 3 * 1024 * 1024
FS_WRITE_CHUNK = 262_144
FS_SINGLE_WRITE_MAX = 8 * 1024 * 1024
UPLOAD_DIR = "workspace/user/files"

_EXT_MIME = {
    "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
    "webp": "image/webp", "gif": "image/gif", "svg": "image/svg+xml",
    "heic": "image/heic", "heif": "image/heif", "avif": "image/avif",
    "mp4": "video/mp4", "m4v": "video/mp4", "webm": "video/webm",
    "mov": "video/quicktime", "mp3": "audio/mpeg", "wav": "audio/wav",
    "ogg": "audio/ogg", "m4a": "audio/mp4", "pdf": "application/pdf",
}
_MEDIA_EXTS = {e for e, m in _EXT_MIME.items()
               if m.split("/")[0] in ("image", "video", "audio")}


def infer_mime_from_ext(name_or_path: str) -> Optional[str]:
    clean = re.split(r"[?#]", name_or_path or "", maxsplit=1)[0]
    if "." not in clean.rsplit("/", 1)[-1]:
        return None
    return _EXT_MIME.get(clean.rsplit(".", 1)[-1].lower())


def detect_mime_from_magic(data: bytes) -> Optional[str]:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(data) >= 12 and data[4:8] == b"ftyp":
        return "video/mp4"
    if data.startswith(b"\x1a\x45\xdf\xa3"):
        return "video/webm"
    if data.startswith(b"ID3"):
        return "audio/mpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "audio/wav"
    if data.startswith(b"%PDF-"):
        return "application/pdf"
    return None


def classify_media_kind(value: str = "", mime: Optional[str] = None,
                        name: Optional[str] = None) -> str:
    """image/video/audio/file；mime 优先，其次扩展名。"""
    m = (mime or "").strip().lower()
    if m.startswith("data:"):
        m = m[5:].split(";", 1)[0]
    for kind in ("image", "video", "audio"):
        if m.startswith(kind + "/"):
            return kind
    for cand in (value, name or ""):
        mm = infer_mime_from_ext(cand or "")
        if mm:
            k = mm.split("/")[0]
            return k if k in ("image", "video", "audio") else "file"
    return "file"


@dataclass
class MediaCandidate:
    """一个待解析的媒体引用。source_type: daemon|http|data。"""
    kind: str                      # image|video|audio|file
    source_type: str
    value: str                     # daemon 相对路径 / http URL / data URL
    mime_type: Optional[str] = None
    name: Optional[str] = None
    fallback_url: Optional[str] = None   # variants.original 等 http 备选

    @property
    def dedup_key(self) -> str:
        if self.source_type == "data":
            return f"data:{len(self.value)}:{self.value[:64]}"
        return f"{self.source_type}:{self.value}"


def normalize_daemon_rel_path(raw: str) -> Optional[str]:
    """任意 daemon 引用归一为工作区相对路径；非法/越界返回 None。"""
    s = (raw or "").strip()
    if not s or len(s) > 4096 or "\\" in s or "\x00" in s:
        return None
    if s.startswith(("https://", "http://")):
        s = urllib.parse.urlparse(s).path
        s = urllib.parse.unquote(s)
    elif s.startswith("sandbox://"):
        s = re.split(r"[?#]", s[len("sandbox://"):], maxsplit=1)[0]
    else:
        s = re.split(r"[?#]", s, maxsplit=1)[0]
    for marker in ("/fs/raw/", "fs/raw/", "/media/raw/", "media/raw/"):
        if marker in s:
            s = s.split(marker, 1)[1]
            break
    if s.startswith("/home/hatch/workspace/"):
        s = "workspace/" + s[len("/home/hatch/workspace/"):]
    elif s.startswith("/home/hatch/"):
        s = "workspace/" + s[len("/home/hatch/"):].lstrip("/")
    rel = s.lstrip("/")
    if not rel or any(seg in ("", ".", "..") for seg in rel.split("/")):
        return None
    return rel


def is_daemon_ref(s: str) -> bool:
    return (s.startswith("sandbox://") or "/fs/raw/" in s
            or "/media/raw/" in s or s.startswith("/home/hatch/")
            or s.startswith("workspace/")
            or (s.startswith("/") and not s.startswith("//")))


def is_uploaded_path(path: str) -> bool:
    rel = normalize_daemon_rel_path(path) or path.strip().lstrip("/")
    return rel.lower().startswith(UPLOAD_DIR + "/")


def filter_uploaded(cands: list[MediaCandidate],
                    uploaded_paths: Iterable[str] = ()) -> list[MediaCandidate]:
    """剔除用户自己上传的参考图回显，避免把参考图当生成结果。"""
    ups = {p.strip().lstrip("/").lower() for p in uploaded_paths}
    out = []
    for c in cands:
        if c.source_type == "daemon" and (
                is_uploaded_path(c.value) or c.value.lower() in ups):
            continue
        out.append(c)
    return out


def _s(v: Any) -> Optional[str]:
    if isinstance(v, str) and v.strip():
        return v.strip()
    return None


class _CandBag:
    """候选收集器：按 dedup_key 去重，后到者补 fallback/mime/name/kind。"""

    def __init__(self) -> None:
        self.items: list[MediaCandidate] = []
        self._idx: dict[str, int] = {}

    def add(self, cand: MediaCandidate) -> None:
        i = self._idx.get(cand.dedup_key)
        if i is None:
            self._idx[cand.dedup_key] = len(self.items)
            self.items.append(cand)
            return
        old = self.items[i]
        old.fallback_url = old.fallback_url or cand.fallback_url
        old.mime_type = old.mime_type or cand.mime_type
        old.name = old.name or cand.name
        if old.kind == "file" and cand.kind != "file":
            old.kind = cand.kind

    def add_daemon(self, raw_path: str, hint_kind: Optional[str] = None,
                   mime: Optional[str] = None, name: Optional[str] = None,
                   fallback_url: Optional[str] = None) -> None:
        rel = normalize_daemon_rel_path(raw_path)
        if not rel:
            return
        mime = mime or infer_mime_from_ext(rel)
        kind = classify_media_kind(rel, mime, name)
        if kind == "file" and hint_kind:
            h = hint_kind.lower()
            kind = {"image": "image", "media": "image", "video": "video",
                    "audio": "audio"}.get(h, kind)
        self.add(MediaCandidate(
            kind, "daemon", rel, mime,
            name or rel.rsplit("/", 1)[-1] or None, fallback_url))


# ----- 文本形态：markdown / 方括号标签 / 裸路径 -----
_MD_LINK = re.compile(r"(!?)\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
_BRACKET = re.compile(r"\[([^\[\]\n]{4,})\](?!\()")
_PLAIN_TOKEN = re.compile(r"[^\s`\"'()<>\[\],;]+")
_HEX16 = re.compile(r"^[0-9a-fA-F]{16,}\.(png|jpe?g|gif|webp|heic|heif|avif|svg|mp4|mov|webm|m4v)$")


def _collect_from_text(text: str, bag: _CandBag) -> None:
    if not text:
        return
    for is_img, label, target in _MD_LINK.findall(text):
        target = target.strip()
        if is_daemon_ref(target):
            kind = classify_media_kind(target, None, label or None)
            if is_img or "/fs/raw/" in target or "/media/raw/" in target \
                    or target.startswith("sandbox://") or kind != "file":
                bag.add_daemon(target, "image" if is_img and kind == "file"
                               else None, name=label or None,
                               fallback_url=target if target.startswith(
                                   ("https://", "http://")) else None)
        elif target.startswith(("https://", "http://")):
            kind = classify_media_kind(target)
            if is_img or kind != "file" or "media_grant=" in target:
                bag.add(MediaCandidate(
                    kind if kind != "file" else "image", "http", target,
                    infer_mime_from_ext(target), label or None))
    for inner in _BRACKET.findall(text):
        _collect_bracket(inner.strip(), bag)
    for tok in _PLAIN_TOKEN.findall(text):
        if not (tok.startswith(("workspace/", "/workspace/", "/home/hatch/",
                                 "sandbox://", "/fs/raw/", "/media/raw/"))):
            continue
        ext = re.split(r"[?#]", tok, maxsplit=1)[0].rsplit(".", 1)[-1].lower()
        if ext not in _MEDIA_EXTS or is_uploaded_path(tok):
            continue
        bag.add_daemon(tok)


def _collect_bracket(inner: str, bag: _CandBag) -> None:
    low = inner.lower()
    for prefix, kind in (("image:", "image"), ("video:", "video"),
                         ("audio:", "audio"), ("file:", None)):
        if low.startswith(prefix):
            parts = inner[len(prefix):].split()
            if len(parts) < 2:
                return
            mime, path = parts[0], parts[1]
            if kind and not mime.lower().startswith(kind + "/"):
                return
            k = kind or classify_media_kind(path, mime)
            if path.startswith(("https://", "http://")):
                bag.add(MediaCandidate(k, "http", path, mime,
                                       path.rsplit("/", 1)[-1] or None))
            else:
                bag.add_daemon(path, k, mime)
            return
    base = inner.rsplit("/", 1)[-1]
    if _HEX16.match(base):
        bag.add_daemon(inner, mime=infer_mime_from_ext(inner) or "image/png")


def collect_media_from_text(text: str) -> list[MediaCandidate]:
    bag = _CandBag()
    _collect_from_text(text or "", bag)
    return bag.items


def strip_media_placeholders(text: str) -> str:
    """去掉回复文本里的媒体占位（markdown daemon 图 / 方括号标签）。"""
    def md_sub(m: re.Match) -> str:
        t = m.group(3)
        if m.group(1) and (t.startswith(("sandbox://", "/fs/raw/",
                                          "/media/raw/", "workspace/"))):
            return ""
        return m.group(0)

    out = _MD_LINK.sub(md_sub, text or "")

    def br_sub(m: re.Match) -> str:
        inner = m.group(1).strip()
        low = inner.lower()
        if low.startswith(("image:", "video:", "audio:", "file:")) \
                or _HEX16.match(inner.rsplit("/", 1)[-1]):
            return ""
        return m.group(0)

    out = _BRACKET.sub(br_sub, out)
    return re.sub(r"\n{3,}", "\n\n", out).strip()


# ----- 结构化形态：事件/history JSON 递归 -----
_RECURSE_KEYS = (
    "payload", "content", "messages", "chat_events", "events", "resources",
    "attachments", "files", "media", "variants", "widgets", "placeholders",
    "transcript", "items", "images", "videos", "video", "audios", "audio",
    "artifacts", "tool_result", "tool_call", "tool_calls", "result",
    "output", "part", "parts", "block", "blocks", "elements", "entries",
    "attachment", "file", "image", "data", "message", "delta", "metadata",
)
_MEDIA_TYPES = {"image", "image_url", "video", "audio", "file", "file_ref",
                "attachment", "artifact", "media"}


def _maybe_json(v: Any) -> Any:
    if isinstance(v, str):
        t = v.strip()
        if t.startswith(("{", "[")):
            try:
                return json.loads(t)
            except ValueError:
                return v
    return v


def _variants(node: dict) -> tuple[Optional[str], Optional[str], Optional[str]]:
    """variants.original/thumbnail（或 media/metadata 内嵌）→ (url,mime,path)。"""
    var = node.get("variants")
    if isinstance(var, dict):
        u = _s(var.get("original")) or _s(var.get("thumbnail"))
        if u and u.startswith(("https://", "http://")):
            return u, None, None
    for key in ("media", "metadata"):
        child = _maybe_json(node.get(key))
        if isinstance(child, dict):
            u, mime, path = _variants(child)
            mime = mime or _s(child.get("mime_type")) or _s(child.get("media_type")) \
                or _s(child.get("content_type")) or _s(child.get("mimeType"))
            path = path or _s(child.get("path"))
            if u:
                return u, mime, path
    return None, None, None


def _metadata_media_paths(val: Any, bag: _CandBag, depth: int = 0) -> None:
    """tool 输出 metadata：{media_type, media_paths:[...]}（可嵌 output/stdout）。"""
    if depth > 3:
        return
    obj = _maybe_json(val)
    if not isinstance(obj, dict):
        return
    mtype = _s(obj.get("media_type")) or "image"
    paths = obj.get("media_paths")
    if isinstance(paths, list):
        for p in paths:
            if _s(p):
                bag.add_daemon(p, mtype)
    for key in ("output", "stdout"):
        if key in obj:
            _metadata_media_paths(obj[key], bag, depth + 1)


def _collect_recursive(node: Any, bag: _CandBag, depth: int = 0) -> None:
    if depth > 16 or len(bag.items) >= 32:
        return
    node = _maybe_json(node)
    if isinstance(node, list):
        for item in node:
            _collect_recursive(item, bag, depth + 1)
        return
    if not isinstance(node, dict):
        return
    role = (_s(node.get("role")) or _s(node.get("sender")) or "").lower()
    if role == "user":
        return  # 用户消息里的参考图不是生成结果
    ptype = (_s(node.get("type")) or _s(node.get("kind")) or "").lower()
    var_url, var_mime, var_path = _variants(node)
    mime = (_s(node.get("mime_type")) or _s(node.get("media_type"))
            or _s(node.get("content_type")) or _s(node.get("mimeType"))
            or var_mime)
    name = (_s(node.get("filename")) or _s(node.get("file_name"))
            or _s(node.get("name")) or _s(node.get("title"))
            or _s(node.get("alt")) or _s(node.get("label")))

    if ptype == "tool_call" and isinstance(node.get("result"), dict):
        meta = _maybe_json(node["result"].get("metadata"))
        if isinstance(meta, dict):
            ftype = _s(meta.get("file_type"))
            paths = meta.get("file_paths")
            if isinstance(paths, list):
                for p in paths:
                    if _s(p):
                        bag.add_daemon(p, ftype)
            if "output" in meta:
                _metadata_media_paths(meta["output"], bag)
    if ptype == "text" and isinstance(node.get("text"), str):
        _collect_from_text(node["text"], bag)

    # 内联 base64
    b64 = _s(node.get("data_base64")) or _s(node.get("b64_json")) \
        or _s(node.get("base64"))
    if not b64 and (ptype in ("image", "base64", "video", "audio")
                    or (mime or "").split("/")[0] in ("image", "video", "audio")):
        b64 = _s(node.get("data"))
    src = node.get("source") if isinstance(node.get("source"), dict) else {}
    if not b64 and (_s(src.get("type")) or "").lower() == "base64":
        b64 = _s(src.get("data"))
    eff_mime = mime or _s(src.get("media_type")) or _s(src.get("mime_type"))

    handled = False
    if b64:
        if b64.startswith("data:"):
            data_url = b64
        else:
            m = eff_mime or infer_mime_from_ext(name or "") or "image/png"
            data_url = f"data:{m};base64,{b64}"
        bag.add(MediaCandidate(classify_media_kind(data_url, eff_mime, name),
                               "data", data_url, eff_mime, name, var_url))
        handled = True

    if not handled:
        iu = node.get("image_url")
        url = (_s(node.get("url"))
               or (_s(iu) if isinstance(iu, str)
                   else _s(iu.get("url")) if isinstance(iu, dict) else None)
               or _s(node.get("data_url")) or _s(node.get("href"))
               or _s(node.get("src")) or _s(node.get("uri"))
               or _s(node.get("file_url")) or _s(node.get("download_url"))
               or _s(node.get("media_url")) or _s(node.get("video_url")))
        if url:
            if url.startswith("data:"):
                bag.add(MediaCandidate(
                    classify_media_kind(url, eff_mime, name), "data", url,
                    eff_mime, name, var_url))
                handled = True
            elif is_daemon_ref(url):
                # http 形态的 daemon 引用（如 media_grant 直链）保留原 URL
                # 作 fallback：daemon 拉取失败时还能凭 grant 下载
                bag.add_daemon(url, ptype, eff_mime, name,
                               var_url or (url if url.startswith(
                                   ("https://", "http://")) else None))
                handled = True
            elif url.startswith(("https://", "http://")):
                kind = classify_media_kind(url, eff_mime, name)
                looks_dl = "/download" in url.lower() \
                    or "download=1" in url.lower() or "media_grant=" in url
                if ptype in _MEDIA_TYPES or iu is not None \
                        or kind != "file" or looks_dl:
                    if kind == "file":
                        kind = ("video" if ptype == "video" else
                                "audio" if ptype == "audio" else "image")
                    bag.add(MediaCandidate(kind, "http", url, eff_mime,
                                           name, var_url))
                    handled = True

    if not handled:
        path = (_s(node.get("path")) or _s(node.get("file_path"))
                or _s(node.get("fs_path")) or _s(node.get("local_path"))
                or _s(node.get("relative_path")) or _s(node.get("image_path"))
                or _s(node.get("media_path")) or _s(node.get("video_path"))
                or _s(node.get("output_path")) or var_path)
        if path:
            kind = classify_media_kind(path, eff_mime, name)
            if ptype in _MEDIA_TYPES or kind != "file" or var_url \
                    or any(k in node for k in
                           ("image_path", "media_path", "video_path")):
                bag.add_daemon(path, ptype, eff_mime, name, var_url)
                handled = True

    if not handled and var_url:
        kind = classify_media_kind(var_url, eff_mime, name)
        if kind == "file":
            kind = {"video": "video", "audio": "audio"}.get(ptype, "image")
        bag.add(MediaCandidate(kind, "http", var_url, eff_mime, name))

    for key in _RECURSE_KEYS:
        if key in node:
            _collect_recursive(node[key], bag, depth + 1)


def collect_media_candidates(root: Any) -> list[MediaCandidate]:
    """从任意事件/history JSON 递归提取媒体候选（已去重、剔除 user 回显）。"""
    bag = _CandBag()
    _collect_recursive(root, bag)
    # display_text/content 里的文本形态（结构化递归不扫普通字符串字段）
    if isinstance(root, dict):
        payload = root.get("payload") if isinstance(root.get("payload"), dict) else {}
        for cont in (root, payload):
            for key in ("display_text", "content"):
                if isinstance(cont.get(key), str):
                    _collect_from_text(cont[key], bag)
    return bag.items


# ----- /chat/history 本轮窗口 -----
def _entry_field(entry: Any, key: str) -> Optional[str]:
    if not isinstance(entry, dict):
        return None
    payload = entry.get("payload") if isinstance(entry.get("payload"), dict) else {}
    return _s(entry.get(key)) or _s(payload.get(key))


def history_entries(hist: Any) -> list:
    if not isinstance(hist, dict):
        return []
    root = hist.get("data") or hist.get("result") or hist
    if not isinstance(root, dict):
        return []
    arr = root.get("chat_events") or root.get("messages") \
        or root.get("items") or root
    if not isinstance(arr, list):
        return []
    entries = list(arr)
    seqs = [e.get("seq") for e in entries
            if isinstance(e, dict) and isinstance(e.get("seq"), (int, float))]
    if len(seqs) >= 2 and seqs[0] > seqs[-1]:
        entries.sort(key=lambda e: e.get("seq", float("inf"))
                     if isinstance(e, dict) else float("inf"))
    return entries


def _entry_role(entry: Any) -> str:
    event = (_entry_field(entry, "event")
             or _entry_field(entry, "event_name") or "").lower()
    role = (_entry_field(entry, "role") or event
            or _entry_field(entry, "type") or "").lower()
    if event == "message.user" or role.endswith(".user"):
        return "user"
    if role.endswith(".assistant"):
        return "assistant"
    return role


def history_turn(hist: Any, node_id: str = "",
                 fallback_latest: bool = False) -> list:
    """本轮条目：匹配 node_id 的 user 条目之后、下一条 user 之前。

    node_id 匹配 node_id/client_node_id/request_id/message_id/id 及
    metadata 内同名字段。匹配不到且 fallback_latest 时取最后一轮。
    """
    entries = history_entries(hist)
    if not entries:
        return []
    node = (node_id or "").strip()
    idx = None
    if node:
        for i, e in enumerate(entries):
            if _entry_role(e) != "user" or not isinstance(e, dict):
                continue
            payload = e.get("payload") if isinstance(e.get("payload"), dict) else {}
            meta = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
            meta2 = e.get("metadata") if isinstance(e.get("metadata"), dict) else {}
            ids = [_entry_field(e, k) for k in
                   ("node_id", "client_node_id", "request_id",
                    "message_id", "id")]
            ids += [_s(meta.get(k)) for k in ("node_id", "client_node_id")]
            ids += [_s(meta2.get(k)) for k in ("node_id", "client_node_id")]
            if node in ids:
                idx = i
    if idx is None:
        if not fallback_latest:
            return []
        for i in range(len(entries) - 1, -1, -1):
            if _entry_role(entries[i]) == "user":
                idx = i
                break
        if idx is None:
            return []
    turn = []
    for e in entries[idx + 1:]:
        if _entry_role(e) == "user":
            break
        turn.append(e)
    return turn


def extract_media_from_history(hist: Any, node_id: str = "",
                               fallback_latest: bool = False
                               ) -> list[MediaCandidate]:
    bag = _CandBag()
    for entry in history_turn(hist, node_id, fallback_latest):
        for cand in collect_media_candidates(entry):
            bag.add(cand)
    return filter_uploaded(bag.items)


# ----- 完成判定 / 额度 -----
_PENDING_STOP = {"tool_use", "tool_calls", "requires_action", "approval",
                 "needs_review", "waiting_review", "pending_review",
                 "review_required"}
_PENDING_STATUS = {"waiting_approval", "pending_approval", "needs_review",
                   "waiting_review", "pending_review", "review_required",
                   "in_progress", "running", "pending", "generating"}


def message_done_has_pending_work(payload: dict) -> bool:
    """message_done 后是否还有工具/审批/后台任务在跑（媒体可能还没到）。"""
    if not isinstance(payload, dict):
        return False
    stop = (_s(payload.get("stop_reason"))
            or _s(payload.get("finish_reason")) or "").lower()
    if stop in _PENDING_STOP:
        return True
    if (_s(payload.get("status")) or "").lower() in _PENDING_STATUS:
        return True
    if isinstance(payload.get("actions"), list) and payload["actions"]:
        return True
    if _s(payload.get("background_job_id")) or payload.get("is_background"):
        return True
    ph = payload.get("placeholders")
    if isinstance(ph, list) and any(
            isinstance(p, dict) and (p.get("resolved") is False
                                     or (_s(p.get("status")) or "").lower()
                                     in _PENDING_STATUS)
            for p in ph):
        return True
    return False


def detect_media_quota_exhausted(text: str) -> Optional[str]:
    """额度/地区限制文案识别，命中返回可读原因（中英文，见 scheduler）。"""
    try:
        from api.scheduler import classify_quota
        cls = classify_quota(text or "")
        if cls:
            return cls["label"]
    except Exception:
        pass
    low = (text or "").lower()
    if any(k in low for k in ("video_weekly_budget_exhausted",
                              "media_weekly_budget_exhausted",
                              "weekly video generation limit",
                              "reached your weekly video")):
        return "视频周额度已用完"
    if any(k in low for k in ("video_daily_budget_exhausted",
                              "media_daily_budget_exhausted",
                              "daily video generation limit",
                              "reached your daily video")):
        return "视频日额度已用完"
    if "video" in low and "limit" in low and any(
            k in low for k in ("reached", "exhaust", "exceed", "used up")):
        return "视频生成额度已达上限"
    if any(k in low for k in ("not available in your region",
                              "not available in your country",
                              "该地区暂不支持", "所在地区不支持")):
        return "当前地区不支持该媒体生成"
    return None


def text_promises_async_media(text: str) -> bool:
    """回复只承诺稍后交付（后台生成中），需继续等而非当完成。"""
    t = text or ""
    return any(k in t for k in ("正在生成", "生成中", "稍后", "马上就好",
                                "请稍等", "完成后", "generating",
                                "in progress", "will be ready"))


# ----- 请求构造：prompt / 附件 -----
def build_media_prompt(kind: str, prompt: str, has_refs: bool = False,
                       aspect_ratio: Optional[str] = None,
                       size: Optional[str] = None,
                       duration: Optional[float] = None,
                       extra: Optional[str] = None) -> str:
    """生图/生视频 prompt 包装：直出、不反问、不用历史素材。"""
    p = (prompt or "").strip()
    parts: list[str] = []
    if kind == "video":
        if has_refs:
            parts.append("基于我本次上传附带的参考图片生成视频"
                         "（以第一张作为起始帧/主要参考，其余作主体与风格参考；"
                         f"严禁使用历史图片或其他图像）：{p}")
        else:
            parts.append(f"全新文生视频创作（纯文本生成，严禁参考任何历史图片"
                         f"或上下文）：生成一个视频：{p}")
        if duration:
            parts.append(f"时长严格为 {duration:g} 秒")
        parts.append("通道要求：请直接使用 Muse 内置通道立即生成并交付成品"
                     "视频文件，无需向我确认通道或连接，不要只记待生成清单；"
                     "严禁在生成前停下来核对细节、反问定版或只输出选项等我确认，"
                     "必须直接生成并交付完整成品视频")
    else:
        if has_refs:
            parts.append(f"基于我本次上传附带的参考图片进行生图/编辑，"
                         f"输出一张图片：{p}")
        else:
            parts.append("全新文生图创作（未提供参考图，请勿查找历史相册或"
                         f"向用户索要原图，直接根据文字描述从零生成一张全新图片）：{p}")
        parts.append("直出要求：请直接按上述要求一次生成并交付成品图片，"
                     "严禁在生图前停下来核对细节冲突、反问定版或只输出"
                     "版式选项等我确认")
    ar = (aspect_ratio or "").strip()
    sz = (size or "").strip()
    if ar:
        parts.append(f"画面比例严格为 {ar}")
    elif sz:
        parts.append(f"尺寸/比例：{sz}")
    if extra:
        parts.append(extra.strip())
    return "，".join(x for x in parts if x)


def upload_rel_path(filename: str, idx: int) -> str:
    stem, dot, ext = (filename or "file").strip().rpartition(".")
    if not stem:
        stem, ext = (filename or "file").strip(), ""
    safe_stem = re.sub(r"[^A-Za-z0-9._-]", "_", stem)[:48] or "file"
    safe_ext = re.sub(r"[^A-Za-z0-9.]", "", ("." + ext) if ext else "")[:16]
    tag = uuid.uuid4().hex[:6]
    return f"{UPLOAD_DIR}/{safe_stem}_{idx}_{tag}{safe_ext}"


def fs_write_body(path: str, data: bytes, overwrite: bool, append: bool,
                  create_parent: bool) -> bytes:
    return json.dumps({
        "path": path,
        "data_base64": base64.b64encode(data).decode(),
        "overwrite": overwrite, "append": append,
        "create_parent": create_parent,
    }).encode()


def inline_image_item(mime: str, data: bytes, filename: str) -> dict:
    return {"type": "image", "mime_type": mime,
            "data_base64": base64.b64encode(data).decode(),
            "filename": filename}


def file_ref_item(mime: str, rel_path: str, filename: str) -> dict:
    return {"type": "file_ref", "mime_type": mime, "path": rel_path,
            "filename": filename}


def append_uploaded_manifest(prompt: str, items: list[dict]) -> str:
    """file_ref 附件在 prompt 尾部附清单（agent 按路径取参考素材）。"""
    lines = []
    for item in items:
        if item.get("type") != "file_ref":
            continue
        rel = (item.get("path") or "").strip().lstrip("/")
        if not rel or rel in prompt:
            continue
        lines.append(f"- {item.get('filename') or rel} "
                     f"({item.get('mime_type') or 'application/octet-stream'})"
                     f"：/{rel}（工作区相对路径：{rel}）")
    if not lines:
        return prompt
    block = "[已上传至工作区的参考附件]\n" + "\n".join(lines)
    return f"{prompt.rstrip()}\n\n{block}" if prompt.strip() else block


def parse_data_url(ref: str) -> Optional[tuple[str, bytes]]:
    """data:<mime>;base64,<...> → (mime, bytes)；非 data URL 返回 None。"""
    s = (ref or "").strip()
    if not s.startswith("data:") or "," not in s:
        return None
    meta, payload = s[5:].split(",", 1)
    mime = meta.split(";", 1)[0].strip() or "application/octet-stream"
    try:
        if ";base64" in meta:
            data = base64.b64decode(payload, validate=False)
        else:
            data = urllib.parse.unquote_to_bytes(payload)
    except Exception:
        return None
    return mime, data


def extract_daemon_payload_bytes(raw: bytes, max_bytes: int
                                 ) -> Optional[tuple[bytes, Optional[str]]]:
    """daemon 文件响应 → (字节, mime)：裸字节或 JSON 包裹的 base64/content。"""
    if not raw:
        return None
    if raw[:1] == b"{":
        try:
            val = json.loads(raw)
        except ValueError:
            val = None
        if isinstance(val, dict):
            inner = val.get("result") if isinstance(val.get("result"), dict) else val
            mime = (_s(inner.get("mime_type")) or _s(inner.get("content_type"))
                    or _s(val.get("mime_type")) or _s(val.get("content_type")))
            encoding = (_s(inner.get("encoding"))
                        or _s(val.get("encoding")) or "").lower()
            b64 = (_s(inner.get("data_base64"))
                   or _s(inner.get("content_base64"))
                   or _s(val.get("data_base64"))
                   or _s(val.get("content_base64")))
            if b64:
                pure = b64.split(",", 1)[1] if b64.startswith("data:") \
                    and "," in b64 else b64
                try:
                    data = base64.b64decode(pure)
                except Exception:
                    data = b""
                if data and len(data) <= max_bytes:
                    return data, detect_mime_from_magic(data) or mime
                return None
            text = inner.get("content") or inner.get("data") \
                or val.get("content") or val.get("data")
            if isinstance(text, str) and text:
                looks_text = any(c in text for c in "<\n\r{ ")
                if encoding in ("utf8", "utf-8", "text") \
                        or (encoding != "base64" and looks_text):
                    data = text.encode()
                    return (data, mime) if len(data) <= max_bytes else None
                pure = text.split(",", 1)[1] if text.startswith("data:") \
                    and "," in text else text.strip()
                try:
                    data = base64.b64decode(pure)
                except Exception:
                    data = b""
                if data and len(data) <= max_bytes:
                    return data, detect_mime_from_magic(data) or mime
                if encoding != "base64" and len(text.encode()) <= max_bytes:
                    return text.encode(), mime
                return None
    if len(raw) <= max_bytes:
        return raw, detect_mime_from_magic(raw)
    return None


# ---------- 协议补齐：服务路由 / activity 分类 / 审批 / 错误分类 ----------
# 协议事实：审批端点在 sentinel 服务（service=1），其余 chat/fs/session/
# spaces/history 在 daemon 服务（service=0）。走错服务审批永远拿不到。
def service_for_path(path: str) -> int:
    p = (path or "").split("?", 1)[0]
    return SERVICE_SENTINEL if p == "/approvals" or p.startswith("/approvals/") \
        else SERVICE_DAEMON


_IDLE_ACTIVITIES = frozenset({
    "", "idle", "ready", "done", "completed", "finished", "stopped",
    "error", "failed", "available", "standby", "online", "sleeping",
    "waiting_for_user", "waiting_input"})
_WAITING_ACTIVITIES = frozenset({
    "waiting_for_subagents", "waiting_subagent", "running_tool",
    "executing", "tool_use", "tool_call", "subagent_running", "thinking",
    "working", "processing", "planning", "rendering", "generating",
    "queued", "busy", "searching", "reading", "writing", "browsing",
    "running"})


def classify_activity(code: str) -> str:
    """activity_code → idle / waiting / active。waiting 表示回合还没完，
    message_done 后也不能 settle 截断（子代理/工具还在跑）。"""
    c = (code or "").strip().lower()
    if c in _IDLE_ACTIVITIES:
        return "idle"
    if c in _WAITING_ACTIVITIES:
        return "waiting"
    return "active"


def is_approval_activity(code: str) -> bool:
    c = (code or "").strip().lower()
    return any(k in c for k in (
        "approv", "permission", "consent", "confirm", "egress",
        "requires_action", "action_required", "review"))


def is_subagent_event(ev: dict, payload: Optional[dict] = None) -> bool:
    for box in (ev, payload or {}):
        if isinstance(box, dict):
            for key in ("stream_lane", "transcript_surface"):
                if str(box.get(key) or "").strip().lower() == "subagent":
                    return True
    return False


def is_terminal_tool_event(name: str) -> bool:
    low = (name or "").lower()
    return any(k in low for k in (
        "result", "done", "complete", "finish", "end", "error", "fail",
        "cancel"))


# ---------- 审批（sentinel /approvals） ----------
@dataclass
class ApprovalItem:
    approval_id: str
    title: str = ""
    detail: str = ""
    session_id: str = ""
    options: list = field(default_factory=list)
    expected_message_revision: Optional[int] = None
    raw: dict = field(default_factory=dict)


def _approval_items(container: Any, depth: int = 0) -> list:
    if depth > 4:
        return []
    if isinstance(container, list):
        out = []
        for it in container:
            out.extend(_approval_items(it, depth + 1))
        return out
    if not isinstance(container, dict):
        return []
    aid = _s(container.get("approval_id")) or _s(container.get("id"))
    if aid and any(k in container for k in (
            "decision", "options", "title", "summary", "command",
            "destination", "tool_name", "kind", "status")):
        return [container]
    out = []
    for key in ("approvals", "pending", "items", "data", "result"):
        if key in container:
            out.extend(_approval_items(container[key], depth + 1))
    return out


def parse_pending_approvals(val: Any) -> list:
    """GET /approvals 响应 → ApprovalItem 列表（容忍多层包裹）。"""
    items, seen = [], set()
    for raw in _approval_items(val):
        aid = (_s(raw.get("approval_id")) or _s(raw.get("id")) or "").strip()
        if not aid or aid in seen:
            continue
        status = str(raw.get("status") or "").lower()
        if status in ("approved", "denied", "resolved", "expired",
                      "cancelled", "canceled"):
            continue
        seen.add(aid)
        rev = raw.get("expected_message_revision") or raw.get("message_revision")
        opts = raw.get("options") if isinstance(raw.get("options"), list) else []
        items.append(ApprovalItem(
            approval_id=aid,
            title=_s(raw.get("title")) or _s(raw.get("summary")) or "",
            detail=_s(raw.get("command")) or _s(raw.get("destination"))
                   or _s(raw.get("detail")) or _s(raw.get("explanation")) or "",
            session_id=_s(raw.get("session_id")) or "",
            options=[str(o.get("id") or o.get("value") or o)
                     if isinstance(o, dict) else str(o) for o in opts],
            expected_message_revision=int(rev) if isinstance(rev, (int, float))
            else None,
            raw=raw))
    return items


_DECISION_MAP = {
    "allow": "allow_once", "approve": "allow_once",
    "approve_once": "allow_once", "allow_this_time": "allow_once",
    "allow_always_scoped": "allow_always", "deny": "deny_once",
    "reject": "deny_once", "decline": "deny_once", "cancel": "deny_once",
}


def approval_decide_request(approval_id: str, decision: str,
                            expected_message_revision: Optional[int] = None,
                            always_scope: Optional[str] = None,
                            ) -> tuple:
    """→ (path, body dict)。ID 含路径注入字符直接拒绝。"""
    aid = (approval_id or "").strip()
    if not aid or any(c in aid for c in "/?#\\") or ".." in aid:
        raise ValueError("审批 ID 格式无效")
    wire = _DECISION_MAP.get((decision or "").strip().lower(),
                             (decision or "").strip().lower())
    if wire not in ("allow_once", "allow_always", "deny_once", "deny_always"):
        raise ValueError(f"未知审批决定: {decision}")
    body: dict[str, Any] = {"approval_id": aid, "decision": wire,
                            "notification_channel": "ui"}
    if wire in ("allow_always", "deny_always"):
        scope = (always_scope or "").strip() or "destination_domain"
        body["always_scope"] = scope
        if wire == "allow_always":
            body["allow_always_scope"] = scope
    if expected_message_revision is not None:
        body["expected_message_revision"] = expected_message_revision
    return f"/approvals/{aid}/decide", body


def is_negative_decision(decision: str) -> bool:
    low = (decision or "").lower()
    return any(k in low for k in ("deny", "reject", "cancel", "decline"))


# ---------- 错误分类（决定重试策略） ----------
def classify_protocol_error(msg: str) -> str:
    """→ auth / session_not_found / startup_not_ready / http_rejected /
    transport / unknown。session 失效换新旁聊重试，启动未就绪退避重试，
    HTTP 明确拒绝不重试，传输断线重连重订阅。"""
    low = (msg or "").lower()
    if any(k in low for k in ("401", "403", "needsauth", "登录已过期",
                              "unauthorized", "forbidden")):
        return "auth"
    if any(k in low for k in ("session_not_found", "session not found",
                              "unknown session", "no such session")):
        return "session_not_found"
    if any(k in low for k in ("not ready", "starting", "warming",
                              "vm 暂未分配", "lease", "unavailable")):
        return "startup_not_ready"
    if any(k in low for k in ("http 4", "bad request", "invalid")):
        return "http_rejected"
    if any(k in low for k in ("closed", "disconnect", "reset", "timeout",
                              "connection", "eof", "broken pipe")):
        return "transport"
    return "unknown"


# ---------- 网关凭据缓存（TTL 240s，key 不落明文 cookie） ----------
import hashlib as _hashlib
import threading as _threading
import time as _time

CREDS_CACHE_TTL = 240.0
_CREDS_CACHE: dict = {}
_CREDS_LOCK = _threading.Lock()


def _creds_cache_key(cookie_header: str, proxy_url: str = "") -> str:
    return _hashlib.sha256(
        (cookie_header + "\x00" + (proxy_url or "")).encode()).hexdigest()


def cached_gateway_creds(cookie_header: str, opener=None,
                         proxy_url: str = "", force_refresh: bool = False,
                         now: Optional[float] = None, **kw) -> GatewayCreds:
    """带缓存的 fetch_gateway_creds：同账号同代理 240 秒内复用，
    免每次重连都 wake+lease+token 三连。失败不缓存。"""
    key = _creds_cache_key(cookie_header, proxy_url)
    t = _time.time() if now is None else now
    with _CREDS_LOCK:
        if force_refresh:
            _CREDS_CACHE.pop(key, None)
        else:
            hit = _CREDS_CACHE.get(key)
            if hit and t < hit[1]:
                return hit[0]
            _CREDS_CACHE.pop(key, None)
    creds = fetch_gateway_creds(cookie_header, opener=opener, **kw)
    with _CREDS_LOCK:
        if len(_CREDS_CACHE) > 64:
            _CREDS_CACHE.clear()
        _CREDS_CACHE[key] = (creds, t + CREDS_CACHE_TTL)
    return creds


def invalidate_creds_cache(cookie_header: Optional[str] = None,
                           proxy_url: str = "") -> None:
    with _CREDS_LOCK:
        if cookie_header is None:
            _CREDS_CACHE.clear()
        else:
            _CREDS_CACHE.pop(_creds_cache_key(cookie_header, proxy_url), None)


# ---------- session 辅助 ----------
def extract_session_id(val: Any, depth: int = 0) -> Optional[str]:
    if depth > 5:
        return None
    if isinstance(val, dict):
        sid = val.get("session_id") or val.get("sessionId")
        if isinstance(sid, str) and sid.strip():
            return sid.strip()
        for v in val.values():
            if (r := extract_session_id(v, depth + 1)):
                return r
    elif isinstance(val, list):
        for v in val:
            if (r := extract_session_id(v, depth + 1)):
                return r
    return None


def session_thread_url(session_id: str) -> str:
    return f"{MUSE_ORIGIN}/chat/{urllib.parse.quote(session_id, safe='')}"


def parse_session_thread_url(url: str) -> Optional[str]:
    m = re.search(r"/chat/([A-Za-z0-9_-]{8,})", url or "")
    return m.group(1) if m else None


def isolated_session_start_body() -> bytes:
    return json.dumps({"method": "/api/session/start",
                       "params": {"origin": "fresh",
                                  "lifecycle": "persistent"}}).encode()


# ---------- 流式文本去重 / widget 占位 ----------
def merge_delta_text(current: str, delta: str) -> str:
    """delta 重放去重：整段已在尾部则不重复拼，半重叠只拼新尾巴。"""
    if not delta:
        return current
    if not current:
        return delta
    if current.endswith(delta):
        return current
    for overlap in range(min(len(current), len(delta)), 0, -1):
        if current.endswith(delta[:overlap]):
            return current + delta[overlap:]
    return current + delta


_WIDGET_RE = re.compile(r"\[\[hatch_widget:[^\]]+\]\]")


def strip_widget_placeholders(text: str) -> str:
    return _WIDGET_RE.sub("", text or "").strip()


def history_latest_seq(hist: Any) -> int:
    """history 条目最大 seq（重连后增量对齐水位）。"""
    best = -1
    for e in history_entries(hist):
        if isinstance(e, dict):
            for k in ("seq", "sequence", "index"):
                v = e.get(k)
                if isinstance(v, (int, float)) and v > best:
                    best = int(v)
    return best


def history_entries_after_seq(hist: Any, min_seq: int) -> list:
    out = []
    for e in history_entries(hist):
        if isinstance(e, dict):
            v = e.get("seq") or e.get("sequence") or e.get("index")
            if isinstance(v, (int, float)) and v > min_seq:
                out.append(e)
    return out
