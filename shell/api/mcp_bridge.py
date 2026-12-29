"""MCP 服务：对外暴露画布与生成能力，让 Muse 接管画布。

形态：JSON-RPC 2.0 单端点 POST /mcp，Bearer 管理密钥鉴权（与 /v1
同一把 MUSE2API_KEY），不暴露 cookie。Muse 账号（或任意 MCP 客户端）
连上后可直接操控画布：建/改/连/删节点、改生成配置、触发生图生视频、
查结果、自动整理分类、批量改配置；画布小助理面板是同一套能力的入口。

工具：
- 账号：accounts_list / quota_overview / chat / protocol_sessions
- 生成：image_generate / video_generate
- 画布读：canvas_get（摘要）/ canvas_workflow_get（全量）
- 画布写：canvas_node_create / canvas_node_update / canvas_node_delete /
  canvas_connect / canvas_disconnect / canvas_config_batch /
  canvas_arrange / canvas_generate（触发生成卡）/ canvas_result_get /
  canvas_workflow_put（高危，需 confirm=true）
画布数据与前端共用 data/canvas.json，写后前端刷新即见。
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import time
import uuid
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from api import agnes, protocol_kernel, scheduler

ROOT = Path(__file__).resolve().parents[2]
CANVAS = ROOT / "data" / "canvas.json"
router = APIRouter()

NODE_TYPES = ("scene", "ref", "gen", "result", "prompt", "neg", "merge",
              "note", "upload", "image", "video", "audio", "preview")
ROW_Y = {"scene": 90, "ref": 330, "upload": 330, "prompt": 90, "neg": 330,
         "merge": 330, "note": 90, "gen": 620, "image": 620, "video": 620,
         "audio": 620, "result": 1080, "preview": 1080}
NODE_W = {"gen": 430, "video": 300, "preview": 300}
NODE_H = {"gen": 660, "scene": 300, "ref": 300, "upload": 300,
          "result": 340, "preview": 340, "image": 420, "video": 420,
          "prompt": 180, "neg": 180, "merge": 180, "note": 200, "audio": 240}
MEDIA_DIR = ROOT / "data" / "media"
MODES = ("image", "video", "text", "audio")


def _cfg(args):
    """兼容扁平参数与 config:{mode,prompt,...} 嵌套（MCP 客户端两种都传）。"""
    c = dict(args.get("config") or {}) if isinstance(args.get("config"), dict) else {}
    for k, v in args.items():
        if k != "config" and v is not None:
            c[k] = v
    if c.get("prompt") is not None and not c.get("text"):
        c["text"] = c["prompt"]
    if c.get("duration") is not None and c.get("dur") is None:
        c["dur"] = c["duration"]
    return c


def _infer_mode(t, title, given):
    if given in MODES:
        return given
    if t in MODES:
        return t
    title = title or ""
    if "视频" in title:
        return "video"
    return "image"  # 生成卡默认生图，不再默认 muse-video


def _model_for(mode, given=None):
    return given or {"video": "muse-video", "image": "muse-image"}.get(mode, "muse-spark")


def _rects_overlap(a, b):
    return not (a[0] + a[2] <= b[0] or b[0] + b[2] <= a[0]
                or a[1] + a[3] <= b[1] or b[1] + b[3] <= a[1])


def _free_spot(w, t, x0=60, y0=90):
    """找不与现有节点重叠的位置：从 (x0,y0) 向下扫，满列右移。"""
    nw, nh = NODE_W.get(t, 280), NODE_H.get(t, 300)
    rects = [(n.get("x") or 0, n.get("y") or 0, NODE_W.get(n.get("type"), 280),
              NODE_H.get(n.get("type"), 300)) for n in w.get("nodes", [])]
    x, y = x0, y0
    for _ in range(400):
        if not any(_rects_overlap((x, y, nw, nh), r) for r in rects):
            return x, y
        y += 60
        if y > y0 + 2400:
            x += nw + 90; y = y0
    return x, y


def _arrange(w):
    """按连线深度分列（上游左、下游右），列内按估算高度堆叠避让，
    连线不回绕、节点不重叠。无连线节点按类型排首列。"""
    nodes = w.get("nodes", [])
    by_id = {n["id"]: n for n in nodes}
    depth = {n["id"]: 0 for n in nodes}
    for _ in range(len(nodes) + 1):
        changed = False
        for e in w.get("edges", []):
            if e.get("from") in depth and e.get("to") in depth:
                d = depth[e["from"]] + 1
                if d > depth[e["to"]] and d <= len(nodes):
                    depth[e["to"]] = d; changed = True
        if not changed:
            break
    cols = {}
    for n in sorted(nodes, key=lambda n: (depth[n["id"]],
                                          ROW_Y.get(n.get("type"), 620),
                                          n.get("y") or 0, n.get("x") or 0)):
        cols.setdefault(depth[n["id"]], []).append(n)
    x = 60
    for d in sorted(cols):
        col_w = max(NODE_W.get(n.get("type"), 280) for n in cols[d])
        y = 90
        for n in cols[d]:
            n["x"], n["y"] = x, y
            y += NODE_H.get(n.get("type"), 300) + 70
        x += col_w + 130
    return len(nodes)


async def localize_media(url: str) -> str:
    """远程媒体转存本地 data/media，返回 /media/...；失败原样返回。
    上游媒体 URL 带签名会过期、跨域黑屏，转存后本地直出可播。"""
    if not url or url.startswith("/media/"):
        return url
    try:
        MEDIA_DIR.mkdir(parents=True, exist_ok=True)
        if url.startswith("data:"):
            head, b64 = url.split(",", 1)
            mime = head[5:].split(";")[0]
            ext = {"image/png": ".png", "image/jpeg": ".jpg",
                   "video/mp4": ".mp4", "video/webm": ".webm"}.get(mime, ".bin")
            data = base64.b64decode(b64)
        elif url.startswith("https://"):
            from urllib.parse import urlparse
            host = urlparse(url).hostname or ""
            if not host.endswith((".metaaivm.com", ".meta.ai", ".muse.ai")):
                return url
            import httpx
            async with httpx.AsyncClient(follow_redirects=True, timeout=180) as c:
                r = await c.get(url)
                r.raise_for_status()
                data = r.content
            ct = r.headers.get("content-type", "")
            ext = (".mp4" if "mp4" in ct or ".mp4" in url else
                   ".webm" if "webm" in ct else
                   ".png" if "png" in ct else ".jpg" if "jpeg" in ct else ".bin")
        else:
            return url
        if not data or len(data) > 300 * 1024 * 1024:
            return url
        name = hashlib.sha256(data).hexdigest()[:24] + ext
        f = MEDIA_DIR / name
        if not f.is_file():
            f.write_bytes(data)
        return "/media/" + name
    except Exception:
        return url



def _tool(name, desc, props=None, required=None):
    return {"name": name, "description": desc,
            "inputSchema": {"type": "object", "properties": props or {},
                            "required": required or []}}


TOOLS = [
    _tool("accounts_list", "列出账号池（脱敏：标签/可用/额度/代理出口）"),
    _tool("quota_overview", "额度总览：可用账号数与各账号额度"),
    _tool("chat", "用指定或轮转账号协议直连对话",
          {"message": {"type": "string"}, "account_id": {"type": "string"}},
          ["message"]),
    _tool("protocol_sessions", "指定账号的旁聊会话列表",
          {"account_id": {"type": "string"}}, ["account_id"]),
    _tool("image_generate", "协议生图，返回 data URL",
          {"prompt": {"type": "string"}, "refs": {"type": "array"},
           "account_id": {"type": "string"}}, ["prompt"]),
    _tool("video_generate", "生视频：默认协议账号池；model=agnes-video-2.5-flash 走 Agnes 通道（720P/4-12秒/参考图最多5张）",
          {"prompt": {"type": "string"}, "first_frame": {"type": "string"},
           "refs": {"type": "array"}, "account_id": {"type": "string"},
           "model": {"type": "string"}, "ratio": {"type": "string"},
           "dur": {"type": "number"}},
          ["prompt"]),
    _tool("canvas_get", "画布摘要：工作区/节点（id/类型/标题/位置/有无结果）/连线",
          {"workspace_id": {"type": "string"}}),
    _tool("canvas_workflow_get", "读取画布工作流全量 JSON"),
    _tool("canvas_node_create", "新建节点（type: scene/ref/gen/result/prompt/neg/merge/note/image/video/audio/preview）",
          {"type": {"type": "string"}, "title": {"type": "string"},
           "text": {"type": "string"}, "x": {"type": "number"},
           "y": {"type": "number"}, "workspace_id": {"type": "string"},
           "mode": {"type": "string"}, "ratio": {"type": "string"},
           "res": {"type": "string"}, "dur": {"type": "number"},
           "prompt": {"type": "string"}, "neg": {"type": "string"},
           "model": {"type": "string"},
           "config": {"type": "object",
                      "description": "嵌套配置 {mode,prompt,ratio,res,dur,model}，与扁平参数等价"}},
          ["type"]),
    _tool("canvas_node_update", "改节点标题/提示词/生成配置（mode/ratio/res/dur/model）/位置",
          {"node_id": {"type": "string"}, "title": {"type": "string"},
           "text": {"type": "string"}, "neg": {"type": "string"},
           "mode": {"type": "string"}, "ratio": {"type": "string"},
           "res": {"type": "string"}, "dur": {"type": "number"},
           "model": {"type": "string"}, "x": {"type": "number"},
           "y": {"type": "number"}, "workspace_id": {"type": "string"},
           "prompt": {"type": "string"}, "config": {"type": "object"}},
          ["node_id"]),
    _tool("canvas_node_delete", "删除节点及其连线",
          {"node_id": {"type": "string"},
           "workspace_id": {"type": "string"}}, ["node_id"]),
    _tool("canvas_connect", "连线：from 节点输出到 to 节点输入",
          {"from_id": {"type": "string"}, "to_id": {"type": "string"},
           "workspace_id": {"type": "string"}}, ["from_id", "to_id"]),
    _tool("canvas_disconnect", "删连线",
          {"from_id": {"type": "string"}, "to_id": {"type": "string"},
           "workspace_id": {"type": "string"}}, ["from_id", "to_id"]),
    _tool("canvas_config_batch", "批量改生成配置（不传 node_ids 则全部生成卡）",
          {"node_ids": {"type": "array"}, "ratio": {"type": "string"},
           "res": {"type": "string"}, "dur": {"type": "number"},
           "mode": {"type": "string"}, "model": {"type": "string"},
           "workspace_id": {"type": "string"}}),
    _tool("canvas_arrange", "自动整理分类：场景/参考→生成配置→结果分行排布",
          {"workspace_id": {"type": "string"}}),
    _tool("canvas_generate", "触发生成卡/生图/生视频节点，结果写回节点与下游结果节点",
          {"node_id": {"type": "string"}, "account_id": {"type": "string"},
           "workspace_id": {"type": "string"}}, ["node_id"]),
    _tool("canvas_result_get", "查节点结果（媒体/文本/历史数）",
          {"node_id": {"type": "string"},
           "workspace_id": {"type": "string"}}, ["node_id"]),
    _tool("canvas_workflow_put", "全量写入画布工作流（高危，需 confirm=true）",
          {"workflow": {"type": "object"}, "confirm": {"type": "boolean"}},
          ["workflow", "confirm"]),
]


def _key_ok(request: Request) -> bool:
    want = os.environ.get("MUSE2API_KEY", "")
    if not want:
        env = ROOT / ".env"
        if env.is_file():
            for line in env.read_text(errors="ignore").splitlines():
                if line.startswith("MUSE2API_KEY="):
                    want = line.split("=", 1)[1].strip().strip('"').strip("'")
    got = (request.headers.get("authorization") or "").removeprefix("Bearer ").strip()
    return bool(want) and hmac.compare_digest(got, want)


def _pool():
    from api import accounts as account_pool
    return account_pool.get_default_pool()


def _pick(account_id: str | None):
    accts = [a for a in _pool().list_accounts()
             if a.get("enabled", True) and a.get("ok") is not False]
    if account_id:
        return next((a for a in accts if a.get("id") == account_id), None)
    return accts[0] if accts else None


# ---------- 画布存储（与前端共用 data/canvas.json） ----------
def _load_canvas() -> dict:
    if CANVAS.is_file():
        try:
            d = json.loads(CANVAS.read_text(encoding="utf-8"))
            if isinstance(d, dict) and d.get("workspaces"):
                return d
        except Exception:
            pass
    return {"workspaces": [{"id": "ws1", "name": "工作区 1", "nodes": [],
                            "edges": [], "groups": [], "clips": [],
                            "pan": {"x": 30, "y": 90}, "zoom": 1}],
            "active": "ws1"}


def _save_canvas(doc: dict):
    CANVAS.parent.mkdir(parents=True, exist_ok=True)
    tmp = CANVAS.with_suffix(".tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2),
                   encoding="utf-8")
    os.replace(tmp, CANVAS)


def _ws(doc: dict, workspace_id: str | None) -> dict:
    wss = doc.get("workspaces") or []
    if workspace_id:
        w = next((x for x in wss if x.get("id") == workspace_id), None)
        if not w:
            raise ValueError(f"工作区不存在 {workspace_id}")
        return w
    return next((x for x in wss if x.get("id") == doc.get("active")),
                wss[0] if wss else None) or (_ for _ in ()).throw(
                    ValueError("画布为空"))


def _node(w: dict, node_id: str) -> dict:
    n = next((x for x in w.get("nodes", []) if x.get("id") == node_id), None)
    if not n:
        raise ValueError(f"节点不存在 {node_id}")
    return n


def _uid(p: str) -> str:
    return p + uuid.uuid4().hex[:12]


def _summary(doc: dict, w: dict) -> dict:
    return {"active": doc.get("active"),
            "workspaces": [{"id": x.get("id"), "name": x.get("name"),
                            "nodes": len(x.get("nodes", []))}
                           for x in doc.get("workspaces", [])],
            "workspace_id": w.get("id"),
            "nodes": [{"id": n.get("id"), "type": n.get("type"),
                       "title": n.get("title"), "x": n.get("x"),
                       "y": n.get("y"), "mode": n.get("mode"),
                       "ratio": n.get("ratio"), "res": n.get("res"),
                       "dur": n.get("dur"), "model": n.get("model"),
                       "has_media": bool(n.get("media")),
                       "text_preview": (n.get("text") or "")[:80]}
                      for n in w.get("nodes", [])],
            "edges": w.get("edges", [])}


def _find_url(o) -> str:
    if not isinstance(o, dict):
        return ""
    for k in ("url", "image_url", "video_url", "content_url"):
        if isinstance(o.get(k), str) and o[k]:
            return o[k]
    if isinstance(o.get("b64_json"), str):
        return "data:image/png;base64," + o["b64_json"]
    for v in o.values():
        u = _find_url(v)
        if u:
            return u
    return ""


async def _canvas_generate(doc, w, n, account_id):
    acct = None  # 提示词校验后再选账号，空卡不占号池
    ups = [x for x in w.get("nodes", [])
           if any(e.get("from") == x.get("id") and e.get("to") == n.get("id")
                  for e in w.get("edges", []))]
    refs = [u["media"] for u in ups if u.get("media")]
    up_text = "\n".join(u.get("text") or "" for u in ups
                        if u.get("type") in ("prompt", "note")).strip()
    prompt = (n.get("text") or "").strip() or up_text
    if not prompt:
        raise ValueError("提示词为空：先在生成卡填写分镜提示词再开始生成")
    mode = n.get("mode") if n.get("type") == "gen" else n.get("type")
    use_agnes = mode == "video" and agnes.is_agnes_model(n.get("model"))
    acct = None if use_agnes else _pick(account_id)
    if not use_agnes and not acct:
        raise ValueError("没有可用账号")
    if mode == "video":
        parts = [f"画面比例 {n['ratio']}" if n.get("ratio") else "",
                 f"清晰度 {n['res']}" if n.get("res") else "",
                 f"时长 {n['dur']} 秒" if n.get("dur") else ""]
    elif mode == "image":
        parts = [f"画面比例 {n['ratio']}" if n.get("ratio") else "",
                 f"尺寸 {n['size']}px" if n.get("size") else ""]
    elif mode == "audio":
        parts = [f"音色 {n['voice']}" if n.get("voice") else ""]
    else:
        parts = []
    spec = "，".join(x for x in parts if x)
    if spec:
        prompt += f"\n（{spec}）"
    if n.get("neg") and mode in ("image", "video"):
        prompt += f"\n避免：{n['neg']}"
    if mode == "image":
        r, acct = await scheduler.run_with_fallback(
            _pool(), "image",
            lambda a: protocol_kernel.protocol_image(a, prompt, refs=refs or None),
            pinned_id=account_id)
    elif mode == "video" and use_agnes:
        r = await agnes.agnes_video(n.get("text") or prompt, refs=refs,
                                    ratio=n.get("ratio") or "16:9",
                                    dur=n.get("dur") or 10)
    elif mode == "video":
        r, acct = await scheduler.run_with_fallback(
            _pool(), "video",
            lambda a: protocol_kernel.protocol_video(
                a, prompt, first_frame=refs[0] if refs else None,
                refs=refs[1:] or None),
            pinned_id=account_id)
    elif mode in ("text", "audio"):
        reply = await protocol_kernel.protocol_chat(
            acct, [{"role": "user", "content": prompt}])
        n["result"] = reply
        _save_canvas(doc)
        return {"node_id": n["id"], "mode": mode, "result": reply[:2000]}
    else:
        raise ValueError(f"节点类型 {n.get('type')} 不能触发生成")
    url = await localize_media(_find_url(r))
    if not url:
        raise ValueError("未拿到生成结果，请重试")
    n["media"] = url if len(url) < 400000 else ""
    n["history"] = [*(n.get("history") or []), url][-20:]
    n["result"] = ("视频" if mode == "video" else "图片") + "已生成"
    outs = [x for x in w.get("nodes", [])
            if x.get("type") in ("result", "preview") and any(
                e.get("from") == n.get("id") and e.get("to") == x.get("id")
                for e in w.get("edges", []))]
    if outs:
        for o in outs:
            o["media"], o["result"] = n["media"], n["result"]
    elif n.get("type") == "gen":
        ox, oy = _free_spot(w, "result", (n.get("x") or 0) + NODE_W.get(n.get("type"), 280) + 130,
                            n.get("y") or 90)
        o = {"id": _uid("n"), "type": "result", "title": "生成结果",
             "x": ox, "y": oy,
             "text": "", "media": n["media"], "result": n["result"],
             "history": []}
        w["nodes"].append(o)
        w["edges"].append({"from": n["id"], "to": o["id"]})
        outs = [o]
    _save_canvas(doc)
    return {"node_id": n["id"], "mode": mode,
            "account_id": acct["id"] if acct else None,
            "channel": "agnes" if use_agnes else "muse",
            "media": url[:200] + ("…" if len(url) > 200 else ""),
            "media_len": len(url),
            "result_nodes": [o["id"] for o in outs]}


async def _call_tool(name: str, args: dict):
    if name == "accounts_list":
        return {"accounts": _pool().list_accounts()}
    if name == "quota_overview":
        accts = _pool().list_accounts()
        return {"total": len(accts),
                "usable": sum(1 for a in accts
                              if a.get("enabled", True) and a.get("ok") is not False),
                "cooling": scheduler.cooling_accounts(accts, "video"),
                "accounts": [{"id": a.get("id"), "label": a.get("label"),
                              "quota": a.get("quota"),
                              "video_cooldown_until":
                                  a.get("video_cooldown_until"),
                              "video_cooldown_reason":
                                  a.get("video_cooldown_reason"),
                              "ok": a.get("ok")} for a in accts]}
    if name == "chat":
        acct = _pick(args.get("account_id"))
        if not acct:
            raise ValueError("没有可用账号")
        reply = await protocol_kernel.protocol_chat(
            acct, [{"role": "user", "content": args["message"]}])
        return {"account_id": acct["id"], "reply": reply}
    if name == "protocol_sessions":
        acct = _pick(args.get("account_id"))
        if not acct:
            raise ValueError("账号不存在")
        return await protocol_kernel.protocol_sessions(acct)
    if name == "image_generate":
        r, _a = await scheduler.run_with_fallback(
            _pool(), "image",
            lambda a: protocol_kernel.protocol_image(
                a, args["prompt"], refs=args.get("refs") or None),
            pinned_id=args.get("account_id"))
        return r
    if name == "video_generate":
        if agnes.is_agnes_model(args.get("model")):
            refs = ([args["first_frame"]] if args.get("first_frame") else []) \
                + list(args.get("refs") or [])
            return await agnes.agnes_video(args["prompt"], refs=refs,
                                           ratio=args.get("ratio") or "16:9",
                                           dur=args.get("dur") or 10)
        r, _a = await scheduler.run_with_fallback(
            _pool(), "video",
            lambda a: protocol_kernel.protocol_video(
                a, args["prompt"], first_frame=args.get("first_frame"),
                refs=args.get("refs") or None),
            pinned_id=args.get("account_id"))
        return r

    doc = _load_canvas()
    w = _ws(doc, args.get("workspace_id"))
    if name == "canvas_get":
        return _summary(doc, w)
    if name == "canvas_workflow_get":
        return doc
    if name == "canvas_node_create":
        t = args.get("type")
        if t not in NODE_TYPES:
            raise ValueError(f"未知节点类型 {t}，可选 {NODE_TYPES}")
        c = _cfg(args)
        mode = _infer_mode(t, c.get("title"), c.get("mode"))
        fx, fy = _free_spot(w, t)
        n = {"id": _uid("n"), "type": t,
             "title": c.get("title") or t,
             "x": c.get("x", fx), "y": c.get("y", fy),
             "text": c.get("text") or "", "neg": c.get("neg") or "",
             "media": c.get("media") or "",
             "result": "", "history": [],
             "mode": mode,
             "ratio": c.get("ratio") or "16:9",
             "res": c.get("res") or "720p",
             "dur": c.get("dur") or 15,
             "model": _model_for(mode, c.get("model")),
             "count": c.get("count") or 1}
        w.setdefault("nodes", []).append(n)
        _save_canvas(doc)
        return {"node": {k: n[k] for k in ("id", "type", "title", "x", "y", "mode", "model", "text", "ratio", "res", "dur")}}
    if name == "canvas_node_update":
        n = _node(w, args["node_id"])
        c = _cfg(args)
        for f in ("title", "text", "neg", "mode", "ratio", "res", "dur",
                  "model", "x", "y"):
            if c.get(f) is not None:
                n[f] = c[f]
        if c.get("mode") in MODES and not c.get("model"):
            if not (c["mode"] == "video" and agnes.is_agnes_model(n.get("model"))):
                n["model"] = _model_for(c["mode"])
        _save_canvas(doc)
        return {"ok": True, "node_id": n["id"]}
    if name == "canvas_node_delete":
        nid = args["node_id"]
        _node(w, nid)
        w["nodes"] = [x for x in w["nodes"] if x.get("id") != nid]
        w["edges"] = [e for e in w.get("edges", [])
                      if e.get("from") != nid and e.get("to") != nid]
        _save_canvas(doc)
        return {"ok": True}
    if name == "canvas_connect":
        _node(w, args["from_id"]); _node(w, args["to_id"])
        edge = {"from": args["from_id"], "to": args["to_id"]}
        if edge not in w.setdefault("edges", []):
            w["edges"].append(edge)
            _save_canvas(doc)
        return {"ok": True, "edges": len(w["edges"])}
    if name == "canvas_disconnect":
        w["edges"] = [e for e in w.get("edges", [])
                      if not (e.get("from") == args["from_id"]
                              and e.get("to") == args["to_id"])]
        _save_canvas(doc)
        return {"ok": True, "edges": len(w["edges"])}
    if name == "canvas_config_batch":
        ids = set(args.get("node_ids") or [])
        c = 0
        for n in w.get("nodes", []):
            if ids and n.get("id") not in ids:
                continue
            if not ids and n.get("type") != "gen":
                continue
            cfg = _cfg(args)
            for f in ("ratio", "res", "dur", "mode", "model"):
                if cfg.get(f) is not None:
                    n[f] = cfg[f]
            if cfg.get("mode") in MODES and not cfg.get("model"):
                n["model"] = _model_for(cfg["mode"])
            c += 1
        _save_canvas(doc)
        return {"ok": True, "updated": c}
    if name == "canvas_arrange":
        count = _arrange(w)
        _save_canvas(doc)
        return {"ok": True, "nodes": count}
    if name == "canvas_generate":
        return await _canvas_generate(doc, w, _node(w, args["node_id"]),
                                      args.get("account_id"))
    if name == "canvas_result_get":
        n = _node(w, args["node_id"])
        media = n.get("media") or ""
        return {"node_id": n["id"], "type": n.get("type"),
                "title": n.get("title"), "result": n.get("result") or "",
                "has_media": bool(media), "media_len": len(media),
                "media_preview": media[:200],
                "history_count": len(n.get("history") or [])}
    if name == "canvas_workflow_put":
        if args.get("confirm") is not True:
            raise ValueError("高危操作：需 confirm=true")
        wf = args.get("workflow")
        if not isinstance(wf, dict) or "workspaces" not in wf:
            raise ValueError("workflow 需含 workspaces")
        _save_canvas(wf)
        return {"ok": True}
    raise ValueError(f"未知工具 {name}")


@router.post("/mcp")
async def mcp_endpoint(request: Request):
    if not _key_ok(request):
        return JSONResponse({"jsonrpc": "2.0", "id": None,
                             "error": {"code": -32001, "message": "unauthorized"}},
                            status_code=401)
    try:
        body = await request.json()
    except Exception:
        body = {}
    rid, method = body.get("id"), body.get("method") or ""
    params = body.get("params") or {}
    try:
        if method == "initialize":
            result = {"protocolVersion": "2024-11-05",
                      "capabilities": {"tools": {}},
                      "serverInfo": {"name": "muse2api-mcp", "version": "1.0"}}
        elif method == "tools/list":
            result = {"tools": TOOLS}
        elif method == "tools/call":
            out = await _call_tool(params.get("name") or "",
                                   params.get("arguments") or {})
            result = {"content": [{"type": "text",
                                   "text": json.dumps(out, ensure_ascii=False)}]}
        elif method == "ping":
            result = {}
        else:
            return JSONResponse({"jsonrpc": "2.0", "id": rid,
                                 "error": {"code": -32601,
                                           "message": f"method not found: {method}"}})
    except Exception as e:  # noqa: BLE001 工具错误回给调用方
        result = {"content": [{"type": "text", "text": str(e)[:500]}],
                  "isError": True}
    return {"jsonrpc": "2.0", "id": rid, "result": result}
