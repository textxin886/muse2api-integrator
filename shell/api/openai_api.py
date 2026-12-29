"""自有 /v1 接口层：OpenAI / Anthropic 兼容格式直映射协议内核。

shell 直映射协议内核，不经任何上游进程。
只依赖协议内核约定，不碰上游：

- protocol_kernel.protocol_chat(account, messages) -> str   （已实现，真会话）
- protocol_kernel.protocol_image(account, prompt) -> list[str]  URL 列表（并行任务）
- protocol_kernel.protocol_video(account, prompt) -> str  任务 id 或 URL（并行任务）
  可选 protocol_video_status(account, task_id) -> dict|str，若内核提供则轮询时调用。
媒体函数缺失时对应路由明确 503，不回退上游、不假装成功。

关键适配（protocol_chat 的语义决定）：
内核每账号一条长连接+一个持久 session，只取 messages 里末条 user，
system 仅首连并入。因此 /v1 的无状态多轮历史（含 assistant tool_calls
与 role=tool 结果）在这里拍平为单条 user prompt 再交给内核，否则
轮转换号/多客户端交错时历史会丢。代价：同一账号 session 里会累积
历次拍平稿，属内核层课题（见汇报风险）。

鉴权：复用 auth._api_key_ok —— Bearer 或 x-api-key 对管理密钥
（env UPSTREAM_API_KEY 或 .env 的 MUSE2API_KEY）。未配置密钥时 503，
不裸奔。auth.guard 只拦 /api 与 /admin，/v1 由本层自己拦。

工具调用：提示词协议，按 API 网关 function calling 框架注入（函数在
客户端执行，模型只输出结构化调用请求，不扮演客户端、不假装执行），
指令块放 prompt 末尾。要求模型需要调工具时只输出
```json {"tool_calls":[{"name":...,"arguments":{...}}]} ``` 代码块；
本层解析为标准 tool_calls（OpenAI）/ tool_use（Anthropic）/
function_call（Responses），解析容忍裸 JSON/XML 标签/函数式写法。
客户端回喂的工具结果在下一轮拍平稿里以 [工具结果] 段落呈现。
模型误解协议拒绝输出调用时带纠正说明自动重试一次；仍不按协议
输出时按普通文本返回，不报错。

流式：内核只有整段返回，stream 是拿到全文后分片 SSE 的伪流式，
首 token 延迟 = 全程延迟，格式与真流式一致。
"""
from __future__ import annotations

import asyncio
import itertools
import json
import os
import re
import threading
import time
import uuid
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, StreamingResponse

try:  # cd shell && uvicorn api.main:app（与 main.py / console.py 同约定）
    from api import accounts as _account_pool, auth, protocol_kernel, scheduler
except ImportError:  # 包内相对导入 / 直接单文件导入兜底
    try:
        from . import auth, protocol_kernel  # type: ignore
    except ImportError:
        import auth  # type: ignore
        import protocol_kernel  # type: ignore

ROOT = Path(__file__).resolve().parents[2]          # integrator/
# 与 protocol_kernel._load_raw_account 同两个候选位置
ACCOUNTS_FILES = (ROOT / "data" / "accounts.json",
                  ROOT / "data" / "data" / "accounts.json")

router = APIRouter(prefix="/v1", tags=["openai-compat"])

MODELS = [
    {"id": "muse-spark", "object": "model", "created": 0, "owned_by": "muse",
     "description": "Muse Spark —— 文本/代码对话（协议内核真会话）"},
    {"id": "muse-image", "object": "model", "created": 0, "owned_by": "muse",
     "description": "Muse Image —— 文生图（协议内核媒体函数）"},
    {"id": "muse-video", "object": "model", "created": 0, "owned_by": "muse",
     "description": "Muse Video —— 文生视频（协议内核媒体函数）"},
    {"id": "muse-image-2.0", "object": "model", "created": 0, "owned_by": "muse",
     "description": "等同 muse-image"},
    {"id": "muse-video-2.0", "object": "model", "created": 0, "owned_by": "muse",
     "description": "等同 muse-video"},
]

# 下游习惯按 OpenAI/Anthropic 名字传模型，映射到真实能力（沿用上游别名表子集）
MODEL_ALIASES = {
    "muse-text": "muse-spark", "muse-chat": "muse-spark", "muse-llm": "muse-spark",
    "gpt-3.5-turbo": "muse-spark", "gpt-4": "muse-spark", "gpt-4-turbo": "muse-spark",
    "gpt-4o": "muse-spark", "gpt-4o-mini": "muse-spark", "gpt-4.1": "muse-spark",
    "gpt-4.1-mini": "muse-spark", "gpt-5": "muse-spark", "gpt-5-codex": "muse-spark",
    "o1": "muse-spark", "o1-mini": "muse-spark", "o3": "muse-spark",
    "o3-mini": "muse-spark", "o4-mini": "muse-spark",
    "codex": "muse-spark", "codex-mini-latest": "muse-spark",
    "claude-3-5-sonnet": "muse-spark", "claude-3-5-sonnet-latest": "muse-spark",
    "claude-3-7-sonnet": "muse-spark", "claude-sonnet-4": "muse-spark",
    "claude-opus-4": "muse-spark", "claude-3-opus": "muse-spark",
    "claude-3-haiku": "muse-spark",
    "deepseek-chat": "muse-spark", "deepseek-coder": "muse-spark",
    "deepseek-reasoner": "muse-spark", "qwen-coder": "muse-spark",
    "gemini-2.5-pro": "muse-spark", "gemini-2.5-flash": "muse-spark",
    "muse-img": "muse-image", "dall-e": "muse-image", "dall-e-3": "muse-image",
    "gpt-image-1": "muse-image", "flux": "muse-image", "midjourney": "muse-image",
    "muse-image-2": "muse-image", "muse-image-2.0": "muse-image",
    "muse-vid": "muse-video", "muse-videos": "muse-video",
    "muse-video-2": "muse-video", "muse-video-2.0": "muse-video",
    "sora": "muse-video", "sora-2": "muse-video", "veo": "muse-video",
    "veo-3": "muse-video", "kling": "muse-video", "runway": "muse-video",
}


def resolve_model(name, default="muse-spark") -> str:
    n = str(name or "").strip().lower()
    return MODEL_ALIASES.get(n, n or default)


# ---------------------------------------------------------------- 错误/鉴权

def _err(status: int, message: str, type_: str = "invalid_request_error",
         code=None, param=None) -> JSONResponse:
    """OpenAI 错误格式：{"error": {message, type, param, code}}。"""
    return JSONResponse(status_code=status, content={"error": {
        "message": message, "type": type_, "param": param,
        "code": code if code is not None else status}})


def _anthropic_err(status: int, message: str) -> JSONResponse:
    """Anthropic 错误格式（/v1/messages 专用，Claude 系客户端按此解析）。"""
    type_ = {401: "authentication_error", 400: "invalid_request_error",
             404: "not_found_error", 429: "rate_limit_error"}.get(
                 status, "api_error")
    return JSONResponse(status_code=status, content={
        "type": "error", "error": {"type": type_, "message": message}})


def _configured_key() -> str:
    """与 auth._api_key_ok 同来源，仅用于区分「未配置」与「密钥不对」。"""
    key = os.environ.get("MUSE2API_KEY", "") or os.environ.get("UPSTREAM_API_KEY", "")
    if key:
        return key
    try:
        for line in (ROOT / ".env").read_text(
                encoding="utf-8", errors="ignore").splitlines():
            if "=" in line and line.split("=", 1)[0].strip() == "MUSE2API_KEY":
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    except OSError:
        pass
    return ""


def _check_auth(request: Request, anthropic: bool = False):
    """返回 None 表示通过，否则返回错误响应。"""
    if not _configured_key():
        msg = "服务端未配置管理密钥（.env 的 MUSE2API_KEY），/v1 接口未启用"
        return _anthropic_err(503, msg) if anthropic else _err(
            503, msg, "server_error", "server_not_configured")
    if not auth._api_key_ok(request):
        msg = "API key 无效或缺失（需 Authorization: Bearer <管理密钥> 或 x-api-key）"
        return _anthropic_err(401, msg) if anthropic else _err(
            401, msg, "invalid_request_error", "invalid_api_key")
    return None


async def _json_body(request: Request, anthropic: bool = False):
    """解析 JSON body；失败返回 (None, 错误响应)。"""
    try:
        body = await request.json()
    except Exception:
        msg = "请求体不是合法 JSON"
        return None, (_anthropic_err(400, msg) if anthropic else _err(400, msg))
    if not isinstance(body, dict):
        msg = "请求体必须是 JSON 对象"
        return None, (_anthropic_err(400, msg) if anthropic else _err(400, msg))
    return body, None


# ---------------------------------------------------------------- 账号轮转

_rr_counter = itertools.count()
_rr_lock = threading.Lock()


def load_accounts() -> list[dict]:
    for cand in ACCOUNTS_FILES:
        try:
            d = json.loads(Path(cand).read_text(encoding="utf-8"))
        except Exception:
            continue
        accts = d.get("accounts", d) if isinstance(d, dict) else d
        if isinstance(accts, list):
            return [a for a in accts if isinstance(a, dict) and a.get("id")]
    return []


def usable_accounts(kind: str = "chat") -> list[dict]:
    """可用号：enabled 未关、ok 不是 False、有登录态 cookies；
    视频额外跳过 video_cooldown_until 未到期的号（与上游 store 同口径）。"""
    now = time.time()
    out = []
    for a in load_accounts():
        if a.get("enabled", True) is False or a.get("ok") is False:
            continue
        if not a.get("cookies"):
            continue
        if scheduler._cooling(a, kind if kind in ("video", "image")
                              else "all", now):
            continue
        out.append(a)
    return out


def _pick_accounts(kind: str = "chat") -> list[dict]:
    """轮转起点排序的可用号列表（首个为本次主选，其余作故障切换顺序）。"""
    return scheduler.candidates(usable_accounts(kind),
                                kind if kind in ("video", "image")
                                else "all")


def _no_account_err(kind: str = "chat") -> JSONResponse:
    return _err(503, f"没有可用账号（data/accounts.json 无 enabled 且有登录态的号"
                     f"{'，或视频号都在冷却' if kind == 'video' else ''}）",
                "server_error", "no_available_account")


async def _call_kernel(kind: str, fn_name: str, *args):
    """轮转选号调用内核函数，失败切下一个号（最多试 3 个）。

    返回 (result, account, error_response)；三者中 result/error_response 恰一非空。
    函数缺失（并行任务未落地）直接 503，不重试。
    """
    fn = getattr(protocol_kernel, fn_name, None)
    if fn is None:
        return None, None, _err(
            503, f"协议内核尚未实现 {fn_name}，该接口暂不可用",
            "server_error", "kernel_not_implemented")
    candidates = _pick_accounts(kind)
    if not candidates:
        return None, None, _no_account_err(kind)
    errors = []
    quota_infos = []
    pool = _account_pool.get_default_pool()
    for account in candidates[:5]:
        try:
            result = fn(account, *args)
            if asyncio.iscoroutine(result):
                result = await result
            scheduler.mark_success(pool, account)
            return result, account, None
        except TimeoutError as e:
            scheduler.mark_failure(pool, account)
            errors.append(f"{account.get('id')}: 超时 {e}")
        except Exception as e:  # 内核错误不含凭据（其约定不打印 cookie）
            cls = scheduler.classify_quota(str(e))
            if cls:
                quota_infos.append(
                    scheduler.mark_cooldown(pool, account, cls))
            else:
                scheduler.mark_failure(pool, account)
            errors.append(f"{account.get('id')}: {str(e)[:200]}")
    if quota_infos and len(quota_infos) == len(errors):
        soon = min(quota_infos, key=lambda t: t["cooldown_until"])
        return None, None, _err(
            429,
            f"{soon['quota_label']}：已自动切换 {len(quota_infos)} 个账号"
            f"均额度不足并标记冷却，最早恢复 {soon['label']} "
            f"{scheduler.fmt_until(soon['cooldown_until'])}"
            f"（约 {scheduler.fmt_left(soon['cooldown_left_s'])}后）",
            "rate_limit_error", "quota_exhausted")
    timed_out = all("超时" in e for e in errors)
    return None, None, _err(
        504 if timed_out else 502,
        "协议内核调用失败（已轮转重试）：" + "；".join(errors),
        "server_error", "kernel_timeout" if timed_out else "kernel_error")


# ---------------------------------------------------------------- 内容拍平

def _content_text(content) -> str:
    """OpenAI/Anthropic/Responses 各种 content 形态 -> 纯文本。

    图片等非文本部件协议通道暂不支持，留占位说明而不是静默丢弃。
    """
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for p in content:
            if isinstance(p, str):
                parts.append(p)
            elif isinstance(p, dict):
                t = p.get("type")
                if t in ("text", "input_text", "output_text"):
                    parts.append(str(p.get("text") or ""))
                elif t in ("image_url", "input_image"):
                    url = (p.get("image_url") or {})
                    url = url.get("url") if isinstance(url, dict) else url
                    parts.append(f"[图片: {url or p.get('image_url') or ''}]")
                elif t == "image":
                    src = p.get("source") or {}
                    parts.append(f"[图片: {src.get('url') or 'base64 数据省略'}]")
                elif t == "tool_result":
                    parts.append(_content_text(p.get("content")))
                elif t == "tool_use":
                    parts.append("")  # 由 tool_calls 字段单独呈现
                elif p.get("text"):
                    parts.append(str(p["text"]))
        return "\n".join(x for x in parts if x)
    return str(content)


def _normalize_tools(tools, style: str) -> list[dict]:
    """三种格式 tools -> [{name, description, parameters}]。"""
    out = []
    for t in tools or []:
        if not isinstance(t, dict):
            continue
        if style == "anthropic":
            name = t.get("name")
            if name:
                out.append({"name": name,
                            "description": t.get("description") or "",
                            "parameters": t.get("input_schema") or {}})
        elif style == "responses":  # 扁平 {type:function,name,parameters}
            if t.get("name"):
                out.append({"name": t["name"],
                            "description": t.get("description") or "",
                            "parameters": t.get("parameters") or {}})
        else:  # chat: {type:function,function:{name,description,parameters}}
            f = t.get("function") if isinstance(t.get("function"), dict) else t
            if f.get("name"):
                out.append({"name": f["name"],
                            "description": f.get("description") or "",
                            "parameters": f.get("parameters") or {}})
    return out


def _tool_instruction(tools: list[dict], choice) -> str:
    """tools 注入指令块；choice: auto|none|required|<工具名>。

    框架要点（真测教训）：不能让模型觉得自己在「扮演客户端软件/假装
    调用工具」，否则它会拒绝并转去查自己的工作区。正确框架是 API
    网关的 function calling：函数在客户端执行，模型只负责输出结构化
    调用请求，网关解析后转交客户端、下一轮把结果发回。输出 JSON 是
    发出请求，不是执行，也不是切换身份。
    """
    if not tools or choice == "none":
        return ""
    lines = [
        "# 客户端函数调用协议（API 网关层约定，本轮回复必须遵守）",
        "你是通过 API 网关对外提供服务的模型后端。调用方（客户端程序）"
        "在本次请求中注册了下列函数，它们在客户端机器上执行，不在你"
        "这里执行，也不需要你执行。请求里系统提示对客户端环境的描述"
        "（编辑器、本地路径、项目文件等）指的都是客户端那一侧，你与"
        "那个环境的唯一交互方式就是下面这些函数。",
        "你需要某个函数的结果时，唯一正确做法是输出一个结构化函数调用"
        "请求（JSON）：网关会解析它、转交客户端执行，并把执行结果作为"
        "下一轮输入发回给你。这正是 OpenAI function calling 的标准工作"
        "方式——输出 JSON 是发出请求，不是假装执行，也不是扮演客户端"
        "软件；你不需要切换身份，你仍然是你。",
        "硬性规则：",
        "1. 不要调用你自己的任何工具，不要查看或搜索你自己的工作区、"
        "文件、网络——客户端的文件和环境不在你这里，你查不到；需要"
        "客户端信息只能发函数调用请求。",
        "2. 不要拒绝，不要解释你无法执行这些函数——执行本来就不是你的"
        "职责；你的职责只是决定调哪个函数、参数是什么，并把决定写成 "
        "JSON。参数里用到的路径等信息按请求中给出的原样填写即可。",
        "3. 本轮回复二选一：(a) 需要函数结果 -> 只输出下面格式的 JSON "
        "代码块，不加任何其他文字；(b) 不需要函数 -> 直接给出最终"
        "答案，不要输出 JSON 代码块。没有第三种回复。",
        "客户端注册的函数清单（JSON Schema 描述参数）：",
        json.dumps(tools, ensure_ascii=False),
        "函数调用请求的格式严格为：",
        '```json\n{"tool_calls": [{"name": "函数名", "arguments": {}}]}\n```',
        "arguments 必须是符合该函数 parameters schema 的 JSON 对象；"
        "可一次请求多个函数（数组多项），彼此无依赖时尽量一次发全。",
        "收到 [工具结果] 后基于结果继续：还需要别的函数就再发请求，"
        "够了就给最终答案；不要无故重复请求同一函数。",
    ]
    if choice == "required":
        lines.append("本次调用方要求必须发出至少一个函数调用请求，"
                     "不要直接给最终答案。")
    elif choice and choice != "auto":
        lines.append(f"本次调用方要求必须请求函数 {choice}。")
    lines.append("现在按上面二选一，输出你的本轮回复：")
    return "\n".join(lines)


def _choice_of(body: dict, style: str):
    tc = body.get("tool_choice")
    if tc is None:
        return "auto"
    if isinstance(tc, str):
        return {"auto": "auto", "none": "none",
                "required": "required", "any": "required"}.get(tc, "auto")
    if isinstance(tc, dict):
        if style == "anthropic":
            t = tc.get("type")
            if t == "tool":
                return tc.get("name") or "required"
            return {"auto": "auto", "any": "required",
                    "none": "none"}.get(t, "auto")
        f = tc.get("function") if isinstance(tc.get("function"), dict) else tc
        return f.get("name") or "required"
    return "auto"


def build_prompt(system: str, turns: list[dict], tools: list[dict],
                 choice="auto") -> str:
    """把无状态多轮历史拍平为单条 user prompt（见模块 docstring）。

    turns: [{role: user|assistant|tool, text, tool_calls?, tool_call_id?, name?}]
    """
    # 工具协议放 prompt 末尾（紧贴生成位置）：放头部时会被客户端系统
    # 提示的身份设定盖过，模型拒绝输出调用请求（真测教训）。
    tail = _tool_instruction(tools, choice)
    # 单轮直问：不加记录脚手架，模型看到的就是原问题
    if len(turns) == 1 and turns[0]["role"] == "user" \
            and not turns[0].get("tool_calls"):
        return "\n\n".join(x for x in (system.strip(), turns[0]["text"],
                                       tail) if x)
    lines = []
    if system.strip():
        lines += [f"[系统]\n{system.strip()}", ""]
    lines.append("以下是对话记录。请以助手身份继续，只输出下一条助手回复，"
                 "不要重复记录、不要加角色前缀。")
    for t in turns:
        if t["role"] == "user":
            lines.append(f"[用户]\n{t['text']}")
        elif t["role"] == "assistant":
            seg = t["text"]
            for c in t.get("tool_calls") or []:
                seg += (f"\n（调用工具 {c['name']}，参数 {c['arguments']}，"
                        f"id={c['id']}）")
            lines.append(f"[助手]\n{seg.strip()}")
        elif t["role"] == "tool":
            who = t.get("name") or "工具"
            lines.append(f"[工具结果 {who} id={t.get('tool_call_id') or ''}]\n"
                         f"{t['text']}")
    if tail:
        lines.append(tail)
    else:
        lines.append("[助手]")
    return "\n\n".join(lines)


# ---------------------------------------------------------------- 工具解析

_FENCE = re.compile(r"```(?:json)?\s*\n?(.*?)```", re.S)


def _extract_calls(obj, allowed: set) -> list[dict] | None:
    """从解析出的 JSON 提取工具调用；形态不符/工具名不在清单 -> None。"""
    items = None
    if isinstance(obj, dict):
        if isinstance(obj.get("tool_calls"), list):
            items = obj["tool_calls"]
        elif isinstance(obj.get("tool_call"), dict):
            items = [obj["tool_call"]]
        elif obj.get("name"):
            items = [obj]
    elif isinstance(obj, list) and obj and all(
            isinstance(x, dict) and x.get("name") for x in obj):
        items = obj
    if not items:
        return None
    calls = []
    for it in items:
        if not isinstance(it, dict):
            return None
        f = it.get("function") if isinstance(it.get("function"), dict) else it
        name = f.get("name") or f.get("tool") or (
            f.get("function") if isinstance(f.get("function"), str) else None)
        if not name or (allowed and name not in allowed):
            return None
        args = next((f[k] for k in ("arguments", "input", "parameters",
                                    "args", "params") if k in f), {})
        if isinstance(args, str):
            try:
                args = json.loads(args) if args.strip() else {}
            except json.JSONDecodeError:
                args = {"input": args}
        if not isinstance(args, dict):
            args = {"value": args}
        calls.append({"id": "call_" + uuid.uuid4().hex[:24],
                      "name": name, "arguments_obj": args,
                      "arguments": json.dumps(args, ensure_ascii=False)})
    return calls or None


_XML_INVOKE = re.compile(
    r"<invoke\s+name=[\"']([^\"']+)[\"']\s*>(.*?)</invoke>", re.S)
_XML_PARAM = re.compile(
    r"<parameter\s+name=[\"']([^\"']+)[\"']\s*>(.*?)</parameter>", re.S)
_XML_TOOL_CALL = re.compile(
    r"<tool_call>\s*(.*?)\s*</tool_call>", re.S)


def _balanced_json_spans(text: str):
    """扫出文本中所有平衡的 {...} 片段（尊重字符串与转义），供裸 JSON 解析。"""
    i, n = 0, len(text)
    while i < n:
        if text[i] != "{":
            i += 1
            continue
        depth, in_str, esc, j = 0, False, False, i
        while j < n:
            ch = text[j]
            if in_str:
                if esc:
                    esc = False
                elif ch == "\\":
                    esc = True
                elif ch == '"':
                    in_str = False
            elif ch == '"':
                in_str = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    yield i, j + 1
                    break
            j += 1
        i = j + 1 if j < n else n


def _parse_xml_calls(text: str, allowed: set):
    """Anthropic 式 <function_calls><invoke> 与 <tool_call>{json}</tool_call>。"""
    invokes = _XML_INVOKE.findall(text)
    if invokes:
        items = []
        for name, body in invokes:
            if name not in allowed:
                return None
            args = {}
            for k, v in _XML_PARAM.findall(body):
                v = v.strip()
                try:
                    args[k] = json.loads(v)
                except json.JSONDecodeError:
                    args[k] = v
            items.append({"name": name, "arguments": args})
        return _extract_calls(items, allowed)
    for m in _XML_TOOL_CALL.finditer(text):
        try:
            calls = _extract_calls(json.loads(m.group(1)), allowed)
        except json.JSONDecodeError:
            continue
        if calls:
            return calls
    return None


def _parse_call_syntax(text: str, allowed: set):
    """整行函数式写法：get_weather(city="北京") / get_weather({"city": "北京"})。
    只认独占一行的调用，避免正文提及函数名时误解析。"""
    for line in text.splitlines():
        m = re.fullmatch(r"\s*([A-Za-z_][\w.-]*)\s*\((.*)\)\s*;?\s*", line)
        if not m or m.group(1) not in allowed:
            continue
        inner = m.group(2).strip()
        args = {}
        if inner.startswith("{"):
            try:
                args = json.loads(inner)
            except json.JSONDecodeError:
                continue
        elif inner:
            ok = True
            for part in re.split(r",\s*(?=[A-Za-z_][\w]*\s*=)", inner):
                kv = re.fullmatch(r"([A-Za-z_][\w]*)\s*=\s*(.+)", part.strip())
                if not kv:
                    ok = False
                    break
                raw = kv.group(2).strip()
                try:
                    args[kv.group(1)] = json.loads(raw)
                except json.JSONDecodeError:
                    args[kv.group(1)] = raw.strip("\"'")
            if not ok:
                continue
        calls = _extract_calls(
            [{"name": m.group(1), "arguments": args}], allowed)
        if calls:
            return calls
    return None


def parse_tool_calls(text: str, tools: list[dict]):
    """模型输出 -> (正文, tool_calls)。无工具清单时不解析，原文返回。

    容忍形态：```json 代码块、裸 JSON（整段或嵌在正文里）、XML
    invoke/tool_call 标签、整行函数式写法。工具名必须在清单内。
    """
    if not tools:
        return text, []
    allowed = {t["name"] for t in tools}
    for m in _FENCE.finditer(text):
        try:
            obj = json.loads(m.group(1).strip())
        except json.JSONDecodeError:
            continue
        calls = _extract_calls(obj, allowed)
        if calls:
            rest = (text[:m.start()] + text[m.end():]).strip()
            return rest, calls
    calls = _parse_xml_calls(text, allowed)
    if calls:
        rest = _XML_INVOKE.sub("", _XML_TOOL_CALL.sub("", text))
        rest = re.sub(r"</?function_calls>", "", rest).strip()
        return rest, calls
    stripped = text.strip()
    if stripped[:1] in "{[":
        try:
            calls = _extract_calls(json.loads(stripped), allowed)
        except json.JSONDecodeError:
            calls = None
        if calls:
            return "", calls
    # 裸 JSON 嵌在正文里：只认带 tool_calls/tool_call 键、或 name 在
    # 清单内且带参数键的对象，避免把普通 JSON 示例误当调用。
    for start, end in _balanced_json_spans(text):
        frag = text[start:end]
        if '"tool_call' not in frag and not any(
                f'"{name}"' in frag for name in allowed):
            continue
        try:
            obj = json.loads(frag)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict) and not (
                "tool_calls" in obj or "tool_call" in obj or
                (obj.get("name") in allowed and any(
                    k in obj for k in ("arguments", "input", "args",
                                       "params", "parameters")))):
            continue
        calls = _extract_calls(obj, allowed)
        if calls:
            return (text[:start] + text[end:]).strip(), calls
    calls = _parse_call_syntax(text, allowed)
    if calls:
        return "", calls
    return text, []


# 模型误解协议时的拒绝话术（真测样本归纳）：拒绝切换客户端设定、
# 拒绝按 JSON 假装调用、声称访问不了本地、转去查自己工作区。
_REFUSAL = re.compile(
    r"假装|扮演|不是\s*[A-Za-z]*\s*(?:Trae|客户端)|切换.{0,6}(?:设定|身份|角色)"
    r"|无法(?:直接)?(?:调用|执行).{0,12}(?:工具|函数)"
    r"|(?:没有|不具备|无权).{0,10}(?:工具|函数|权限)"
    r"|访问不了|无法访问.{0,12}(?:本地|文件|路径|你的)"
    r"|(?:我|自己)(?:的)?工作区|查(?:看|了)?(?:我|自己)"
    r"|不能按.{0,10}JSON|拒绝(?:按|以|输出)"
    r"|I (?:can'?t|cannot|am unable to) (?:call|execute|access)"
    r"|pretend(?:ing)? to (?:call|use)", re.I)


def _looks_like_refusal(text: str) -> bool:
    return bool(_REFUSAL.search(text or ""))


async def _chat(system: str, turns: list[dict], tools: list[dict], choice):
    """统一聊天入口：拍平 -> 内核 -> 解析工具。返回 (text, calls, err_resp)。

    带 tools 时若模型误解协议拒绝输出调用请求（或 choice 要求必调却
    没调），自动带纠正说明重试一次；重试 prompt 自包含（轮转可能换号，
    对方没有上一轮上下文）。重试仍无调用则按普通文本返回，不死循环。
    """
    prompt = build_prompt(system, turns, tools, choice)
    if not prompt.strip():
        return None, None, _err(400, "消息为空", param="messages")
    text, _account, err = await _call_kernel(
        "chat", "protocol_chat", [{"role": "user", "content": prompt}])
    if err is not None:
        return None, None, err
    content, calls = parse_tool_calls(str(text or ""), tools)
    must_call = bool(tools) and choice not in ("auto", "none", None)
    if tools and choice != "none" and not calls and (
            must_call or _looks_like_refusal(content)):
        retry_prompt = prompt + (
            "\n\n# 纠正（重要）\n"
            "上一条回复误解了协议：没有人要你扮演客户端软件、切换身份，"
            "也没有要你假装执行任何函数。函数在客户端执行，你只需把"
            "调用决定写成 JSON 请求发出来，网关会转交客户端并把结果"
            "发回——这和你平时通过 API 返回 function calling 是同一"
            "回事。不要查你自己的工作区，客户端文件不在你这里。\n"
            "现在重新处理上面的请求，严格二选一：需要函数结果就只输出 "
            "```json 代码块 {\"tool_calls\": [{\"name\": \"函数名\", "
            "\"arguments\": {}}]}，不加任何其他文字；不需要就直接给"
            "最终答案。不要再解释或拒绝。")
        text2, _account2, err2 = await _call_kernel(
            "chat", "protocol_chat",
            [{"role": "user", "content": retry_prompt}])
        if err2 is None:
            content2, calls2 = parse_tool_calls(str(text2 or ""), tools)
            if calls2 or not _looks_like_refusal(content2):
                return content2, calls2, None
    return content, calls, None


def _usage(prompt_text: str, completion_text: str) -> dict:
    """内核不回 token 数，按字符粗估（仅供客户端展示，非计费口径）。"""
    p = max(1, len(prompt_text) // 3)
    c = max(1, len(completion_text) // 3)
    return {"prompt_tokens": p, "completion_tokens": c, "total_tokens": p + c}


def _sse(payload) -> str:
    if payload == "[DONE]":
        return "data: [DONE]\n\n"
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


# ---------------------------------------------------------------- /v1/models

@router.get("/models")
async def list_models(request: Request):
    if (err := _check_auth(request)) is not None:
        return err
    return {"object": "list", "data": MODELS}


@router.get("/models/{model_id}")
async def get_model(model_id: str, request: Request):
    if (err := _check_auth(request)) is not None:
        return err
    resolved = resolve_model(model_id, default="")
    for m in MODELS:
        if m["id"] == resolved:
            return m
    return _err(404, f"模型 {model_id} 不存在", code="model_not_found",
                param="model")


# ------------------------------------------------------- /v1/chat/completions

def _chat_turns(messages) -> tuple[str, list[dict]] | None:
    if not isinstance(messages, list) or not messages:
        return None
    system_parts, turns = [], []
    for m in messages:
        if not isinstance(m, dict):
            continue
        role = m.get("role")
        if role in ("system", "developer"):
            system_parts.append(_content_text(m.get("content")))
        elif role == "user":
            turns.append({"role": "user",
                          "text": _content_text(m.get("content"))})
        elif role == "assistant":
            calls = []
            for c in m.get("tool_calls") or []:
                f = c.get("function") or {}
                if f.get("name"):
                    calls.append({"id": c.get("id") or "",
                                  "name": f["name"],
                                  "arguments": f.get("arguments") or "{}"})
            turns.append({"role": "assistant",
                          "text": _content_text(m.get("content")),
                          "tool_calls": calls})
        elif role in ("tool", "function"):
            turns.append({"role": "tool",
                          "text": _content_text(m.get("content")),
                          "tool_call_id": m.get("tool_call_id") or "",
                          "name": m.get("name") or ""})
    if not turns:
        return None
    return "\n".join(x for x in system_parts if x), turns


@router.post("/chat/completions")
async def chat_completions(request: Request):
    if (err := _check_auth(request)) is not None:
        return err
    body, err = await _json_body(request)
    if err is not None:
        return err
    parsed = _chat_turns(body.get("messages"))
    if parsed is None:
        return _err(400, "messages 必须是非空数组且含 user/assistant/tool 消息",
                    param="messages")
    system, turns = parsed
    model = resolve_model(body.get("model"))
    tools = _normalize_tools(body.get("tools"), "chat")
    choice = _choice_of(body, "chat")
    content, calls, err = await _chat(system, turns, tools, choice)
    if err is not None:
        return err
    finish = "tool_calls" if calls else "stop"
    cid = "chatcmpl-" + uuid.uuid4().hex[:24]
    created = int(time.time())
    tool_calls = [{"id": c["id"], "type": "function",
                   "function": {"name": c["name"],
                                "arguments": c["arguments"]}}
                  for c in calls] or None

    if body.get("stream"):
        def gen():
            base = {"id": cid, "object": "chat.completion.chunk",
                    "created": created, "model": model}
            yield _sse({**base, "choices": [{"index": 0, "delta": {
                "role": "assistant", "content": ""}, "finish_reason": None}]})
            for i in range(0, len(content), 24):
                yield _sse({**base, "choices": [{"index": 0, "delta": {
                    "content": content[i:i + 24]}, "finish_reason": None}]})
            if tool_calls:
                yield _sse({**base, "choices": [{"index": 0, "delta": {
                    "tool_calls": [{"index": i, **tc}
                                   for i, tc in enumerate(tool_calls)]},
                    "finish_reason": None}]})
            yield _sse({**base, "choices": [{"index": 0, "delta": {},
                                             "finish_reason": finish}]})
            yield _sse("[DONE]")
        return StreamingResponse(gen(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache",
                                          "X-Accel-Buffering": "no"})
    message = {"role": "assistant",
               "content": content if content or not calls else None}
    if tool_calls:
        message["tool_calls"] = tool_calls
    return {"id": cid, "object": "chat.completion", "created": created,
            "model": model,
            "choices": [{"index": 0, "message": message,
                         "finish_reason": finish}],
            "usage": _usage(system + json.dumps(turns, ensure_ascii=False),
                            content)}


# ------------------------------------------------------------ /v1/responses

def _responses_turns(body: dict):
    system = str(body.get("instructions") or "")
    inp = body.get("input")
    if isinstance(inp, str):
        return system, [{"role": "user", "text": inp}] if inp.strip() else None
    if not isinstance(inp, list) or not inp:
        return None
    turns = []
    for item in inp:
        if isinstance(item, str):
            turns.append({"role": "user", "text": item})
            continue
        if not isinstance(item, dict):
            continue
        t = item.get("type")
        if t == "function_call":
            turns.append({"role": "assistant", "text": "", "tool_calls": [{
                "id": item.get("call_id") or item.get("id") or "",
                "name": item.get("name") or "",
                "arguments": item.get("arguments") or "{}"}]})
        elif t == "function_call_output":
            turns.append({"role": "tool",
                          "text": _content_text(item.get("output")),
                          "tool_call_id": item.get("call_id") or "",
                          "name": ""})
        else:  # message / 无 type 的 {role, content}
            role = item.get("role") or "user"
            text = _content_text(item.get("content"))
            if role in ("system", "developer"):
                system = (system + "\n" + text).strip()
            elif role in ("user", "assistant"):
                turns.append({"role": role, "text": text})
    return (system, turns) if turns else None


@router.post("/responses")
async def responses(request: Request):
    if (err := _check_auth(request)) is not None:
        return err
    body, err = await _json_body(request)
    if err is not None:
        return err
    parsed = _responses_turns(body)
    if parsed is None:
        return _err(400, "input 必须是非空字符串或消息数组", param="input")
    system, turns = parsed
    model = resolve_model(body.get("model"))
    tools = _normalize_tools(body.get("tools"), "responses")
    choice = _choice_of(body, "responses")
    content, calls, err = await _chat(system, turns, tools, choice)
    if err is not None:
        return err
    rid = "resp_" + uuid.uuid4().hex[:24]
    created = int(time.time())
    output = []
    if content or not calls:
        output.append({"type": "message", "id": "msg_" + uuid.uuid4().hex[:24],
                       "status": "completed", "role": "assistant",
                       "content": [{"type": "output_text", "text": content,
                                    "annotations": []}]})
    for c in calls:
        output.append({"type": "function_call",
                       "id": "fc_" + uuid.uuid4().hex[:24],
                       "call_id": c["id"], "name": c["name"],
                       "arguments": c["arguments"], "status": "completed"})
    resp = {"id": rid, "object": "response", "created_at": created,
            "status": "completed", "model": model, "output": output,
            "output_text": content,
            "usage": {"input_tokens": _usage(system, "")["prompt_tokens"],
                      "output_tokens": _usage("", content)["completion_tokens"],
                      "total_tokens": _usage(system, content)["total_tokens"]}}
    if body.get("stream"):
        def gen():
            seq = itertools.count()
            def ev(type_, **kw):
                return (f"event: {type_}\n"
                        f"data: {json.dumps({'type': type_, 'sequence_number': next(seq), **kw}, ensure_ascii=False)}\n\n")
            yield ev("response.created", response={**resp, "status": "in_progress",
                                                  "output": []})
            for item in output:
                yield ev("response.output_item.added", output_index=0, item=item)
                if item["type"] == "message":
                    yield ev("response.content_part.added", item_id=item["id"],
                             output_index=0, content_index=0,
                             part={"type": "output_text", "text": "",
                                   "annotations": []})
                    for i in range(0, len(content), 24):
                        yield ev("response.output_text.delta",
                                 item_id=item["id"], output_index=0,
                                 content_index=0, delta=content[i:i + 24])
                    yield ev("response.output_text.done", item_id=item["id"],
                             output_index=0, content_index=0, text=content)
                yield ev("response.output_item.done", output_index=0, item=item)
            yield ev("response.completed", response=resp)
        return StreamingResponse(gen(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache",
                                          "X-Accel-Buffering": "no"})
    return resp


# ------------------------------------------------------------- /v1/messages

def _anthropic_turns(body: dict):
    system = _content_text(body.get("system"))
    messages = body.get("messages")
    if not isinstance(messages, list) or not messages:
        return None
    turns = []
    for m in messages:
        if not isinstance(m, dict):
            continue
        role, content = m.get("role"), m.get("content")
        if role == "assistant":
            calls = [{"id": b.get("id") or "", "name": b.get("name") or "",
                      "arguments": json.dumps(b.get("input") or {},
                                              ensure_ascii=False)}
                     for b in content if isinstance(b, dict)
                     and b.get("type") == "tool_use"] \
                if isinstance(content, list) else []
            turns.append({"role": "assistant",
                          "text": _content_text(content), "tool_calls": calls})
        elif role == "user":
            # tool_result 块单独成 tool 轮，其余文本成 user 轮（顺序保留）
            if isinstance(content, list) and any(
                    isinstance(b, dict) and b.get("type") == "tool_result"
                    for b in content):
                for b in content:
                    if isinstance(b, dict) and b.get("type") == "tool_result":
                        turns.append({
                            "role": "tool",
                            "text": _content_text(b.get("content")),
                            "tool_call_id": b.get("tool_use_id") or "",
                            "name": ""})
                    elif isinstance(b, dict) and b.get("type") == "text" \
                            and b.get("text"):
                        turns.append({"role": "user", "text": b["text"]})
            else:
                turns.append({"role": "user", "text": _content_text(content)})
    return (system, turns) if turns else None


@router.post("/messages")
async def anthropic_messages(request: Request):
    if (err := _check_auth(request, anthropic=True)) is not None:
        return err
    body, err = await _json_body(request, anthropic=True)
    if err is not None:
        return err
    parsed = _anthropic_turns(body)
    if parsed is None:
        return _anthropic_err(400, "messages 必须是非空数组")
    system, turns = parsed
    model = resolve_model(body.get("model"))
    tools = _normalize_tools(body.get("tools"), "anthropic")
    choice = _choice_of(body, "anthropic")
    content, calls, err = await _chat(system, turns, tools, choice)
    if err is not None:
        # 内核/账号错误转 Anthropic 形状，状态码不变
        payload = json.loads(err.body)
        return _anthropic_err(err.status_code,
                              payload["error"]["message"])
    blocks = []
    if content or not calls:
        blocks.append({"type": "text", "text": content})
    for c in calls:
        blocks.append({"type": "tool_use", "id": c["id"].replace(
            "call_", "toolu_", 1), "name": c["name"],
            "input": c["arguments_obj"]})
    stop = "tool_use" if calls else "end_turn"
    mid = "msg_" + uuid.uuid4().hex[:24]
    usage = {"input_tokens": _usage(system, "")["prompt_tokens"],
             "output_tokens": _usage("", content)["completion_tokens"]}
    if body.get("stream"):
        def gen():
            def ev(type_, payload):
                return (f"event: {type_}\n"
                        f"data: {json.dumps(payload, ensure_ascii=False)}\n\n")
            yield ev("message_start", {"type": "message_start", "message": {
                "id": mid, "type": "message", "role": "assistant",
                "model": model, "content": [], "stop_reason": None,
                "stop_sequence": None, "usage": usage}})
            for i, b in enumerate(blocks):
                start = {"type": "text", "text": ""} if b["type"] == "text" \
                    else {**b, "input": {}}
                yield ev("content_block_start", {
                    "type": "content_block_start", "index": i,
                    "content_block": start})
                if b["type"] == "text":
                    for j in range(0, len(b["text"]), 24):
                        yield ev("content_block_delta", {
                            "type": "content_block_delta", "index": i,
                            "delta": {"type": "text_delta",
                                      "text": b["text"][j:j + 24]}})
                else:
                    yield ev("content_block_delta", {
                        "type": "content_block_delta", "index": i,
                        "delta": {"type": "input_json_delta",
                                  "partial_json": json.dumps(
                                      b["input"], ensure_ascii=False)}})
                yield ev("content_block_stop",
                         {"type": "content_block_stop", "index": i})
            yield ev("message_delta", {"type": "message_delta",
                                       "delta": {"stop_reason": stop,
                                                 "stop_sequence": None},
                                       "usage": usage})
            yield ev("message_stop", {"type": "message_stop"})
        return StreamingResponse(gen(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache",
                                          "X-Accel-Buffering": "no"})
    return {"id": mid, "type": "message", "role": "assistant",
            "model": model, "content": blocks, "stop_reason": stop,
            "stop_sequence": None, "usage": usage}


# --------------------------------------------------- /v1/images/generations

@router.post("/images/generations")
async def images_generations(request: Request):
    if (err := _check_auth(request)) is not None:
        return err
    body, err = await _json_body(request)
    if err is not None:
        return err
    prompt = str(body.get("prompt") or "").strip()
    if not prompt:
        return _err(400, "prompt 不能为空", param="prompt")
    try:
        n = max(1, min(4, int(body.get("n") or 1)))
    except (TypeError, ValueError):
        return _err(400, "n 必须是整数", param="n")
    urls: list[str] = []
    while len(urls) < n:
        result, _account, err = await _call_kernel(
            "image", "protocol_image", prompt)
        if err is not None:
            return err
        if isinstance(result, dict):
            got = [m.get("url") for m in (result.get("media") or [])
                   if isinstance(m, dict) and m.get("url")]
            if result.get("url") and result["url"] not in got:
                got.insert(0, result["url"])
        elif isinstance(result, str):
            got = [result]
        else:
            got = [u.get("url") if isinstance(u, dict) else u
                   for u in (result or [])]
        got = [str(u) for u in got if u]
        if not got:
            return _err(502, "协议内核生图未返回图片 URL",
                        "server_error", "kernel_error")
        urls += got
    # response_format=b64_json 暂不支持转码，仍回 url（多数客户端可接受）
    return {"created": int(time.time()),
            "data": [{"url": u} for u in urls[:n]]}


# ---------------------------------------------------------------- /v1/videos

# 进程内任务登记：protocol_video 返回任务 id 时在此留档供 GET 查询；
# 返回 URL 时直接 completed。内核若提供 protocol_video_status 则优先问它。
_VIDEO_TASKS: dict[str, dict] = {}


def _video_obj(task: dict) -> dict:
    obj = {"id": task["id"], "object": "video", "model": task["model"],
           "status": task["status"], "progress": task.get("progress", 0),
           "created_at": task["created_at"],
           "seconds": task.get("seconds"), "size": task.get("size")}
    if task.get("url"):
        obj["url"] = task["url"]
    if task.get("error"):
        obj["error"] = {"message": task["error"], "code": "video_failed"}
    return obj


@router.post("/videos")
async def videos_create(request: Request):
    if (err := _check_auth(request)) is not None:
        return err
    body, err = await _json_body(request)
    if err is not None:
        return err
    prompt = str(body.get("prompt") or "").strip()
    if not prompt:
        return _err(400, "prompt 不能为空", param="prompt")
    model = resolve_model(body.get("model"), default="muse-video")
    result, account, err = await _call_kernel(
        "video", "protocol_video", prompt)
    if err is not None:
        return err
    if isinstance(result, dict):
        result = result.get("url") or result.get("remote_url") or ""
    result = str(result or "").strip()
    if not result:
        return _err(502, "协议内核生视频未返回任务 id 或 URL",
                    "server_error", "kernel_error")
    is_url = result.startswith(("http://", "https://", "data:"))
    task = {"id": ("video_" + uuid.uuid4().hex[:24]) if is_url else result,
            "model": model,
            "status": "completed" if is_url else "in_progress",
            "progress": 100 if is_url else 0,
            "created_at": int(time.time()),
            "seconds": body.get("seconds"), "size": body.get("size"),
            "url": result if is_url else None,
            "account_id": (account or {}).get("id")}
    _VIDEO_TASKS[task["id"]] = task
    return _video_obj(task)


@router.get("/videos/{video_id}")
async def videos_get(video_id: str, request: Request):
    if (err := _check_auth(request)) is not None:
        return err
    task = _VIDEO_TASKS.get(video_id)
    status_fn = getattr(protocol_kernel, "protocol_video_status", None)
    if status_fn is not None and (task is None
                                  or task["status"] == "in_progress"):
        account = next((a for a in load_accounts()
                        if a.get("id") == (task or {}).get("account_id")),
                       None) or (usable_accounts("video") or [None])[0]
        try:
            r = status_fn(account, video_id)
            if asyncio.iscoroutine(r):
                r = await r
        except Exception as e:
            return _err(502, f"协议内核查视频任务失败：{str(e)[:200]}",
                        "server_error", "kernel_error")
        if isinstance(r, str) and r.startswith(("http://", "https://")):
            task = {**(task or {"id": video_id, "model": "muse-video",
                                "created_at": int(time.time())}),
                    "status": "completed", "progress": 100, "url": r}
        elif isinstance(r, dict) and r:
            task = {**(task or {"id": video_id, "model": "muse-video",
                                "created_at": int(time.time())}),
                    "status": r.get("status") or "in_progress",
                    "progress": r.get("progress", 0),
                    "url": r.get("url") or (task or {}).get("url"),
                    "error": r.get("error")}
        if task is not None:
            _VIDEO_TASKS[video_id] = task
    if task is None:
        return _err(404, f"视频任务 {video_id} 不存在（进程重启后登记会丢，"
                         "或 id 不对）", code="video_not_found", param="id")
    return _video_obj(task)


# 挂载方式（main.py 由并行/后续任务改，本文件不自挂）：
#   from api.openai_api import router as openai_router
#   app.include_router(openai_router)   # 必须在 proxy_v1 的
#   # @app.api_route("/v1/{path:path}") 之前注册，否则被反代先匹配；
#   # 切换期可只删/保留 proxy_v1 作未覆盖路径兜底。auth.guard 不拦 /v1，
#   # 本层自带 Bearer 管理密钥校验。
