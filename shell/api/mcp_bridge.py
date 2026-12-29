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

import hmac
import json
import os
import time
import uuid
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from api import protocol_kernel

ROOT = Path(__file__).resolve().parents[2]
CANVAS = ROOT / "data" / "canvas.json"
router = APIRouter()

NODE_TYPES = ("scene", "ref", "gen", "result", "prompt", "neg", "merge",
              "note", "upload", "image", "video", "audio", "preview")
ROW_Y = {"scene": 90, "ref": 330, "upload": 330, "prompt": 90, "neg": 330,
         "merge": 330, "note": 90, "gen": 620, "image": 620, "video": 620,
         "audio": 620, "result": 1080, "preview": 1080}
NODE_W = {"gen": 430, "video": 300, "preview": 300}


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
    _tool("video_generate", "协议生视频，返回 data URL（耗时较长）",
          {"prompt": {"type": "string"}, "first_frame": {"type": "string"},
           "refs": {"type": "array"}, "account_id": {"type": "string"}},
          ["prompt"]),
    _tool("canvas_get", "画布摘要：工作区/节点（id/类型/标题/位置/有无结果）/连线",
          {"workspace_id": {"type": "string"}}),
    _tool("canvas_workflow_get", "读取画布工作流全量 JSON"),
    _tool("canvas_node_create", "新建节点（type: scene/ref/gen/result/prompt/neg/merge/note/image/video/audio/preview）",
          {"type": {"type": "string"}, "title": {"type": "string"},
           "text": {"type": "string"}, "x": {"type": "number"},
           "y": {"type": "number"}, "workspace_id": {"type": "string"},
           "mode": {"type": "string"}, "ratio": {"type": "string"},
           "res": {"type": "string"}, "dur": {"type": "number"}},
          ["type"]),
    _tool("canvas_node_update", "改节点标题/提示词/生成配置（mode/ratio/res/dur/model）/位置",
          {"node_id": {"type": "string"}, "title": {"type": "string"},
           "text": {"type": "string"}, "neg": {"type": "string"},
           "mode": {"type": "string"}, "ratio": {"type": "string"},
           "res": {"type": "string"}, "dur": {"type": "number"},
           "model": {"type": "string"}, "x": {"type": "number"},
           "y": {"type": "number"}, "workspace_id": {"type": "string"}},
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
           "mode": {"type": "string"},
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
                       "dur": n.get("dur"),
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
    acct = _pick(account_id)
    if not acct:
        raise ValueError("没有可用账号")
    ups = [x for x in w.get("nodes", [])
           if any(e.get("from") == x.get("id") and e.get("to") == n.get("id")
                  for e in w.get("edges", []))]
    refs = [u["media"] for u in ups if u.get("media")]
    up_text = "\n".join(u.get("text") or "" for u in ups
                        if u.get("type") in ("prompt", "note")).strip()
    prompt = (n.get("text") or "").strip() or up_text
    spec = "，".join(x for x in [
        f"画面比例 {n['ratio']}" if n.get("ratio") else "",
        f"清晰度 {n['res']}" if n.get("res") else "",
        f"时长 {n['dur']} 秒" if n.get("dur") else ""] if x)
    if spec:
        prompt += f"\n（{spec}）"
    if n.get("neg"):
        prompt += f"\n避免：{n['neg']}"
    if not prompt.strip():
        raise ValueError("节点没有提示词")
    mode = n.get("mode") if n.get("type") == "gen" else n.get("type")
    if mode == "image":
        r = await protocol_kernel.protocol_image(acct, prompt, refs=refs or None)
    elif mode == "video":
        r = await protocol_kernel.protocol_video(
            acct, prompt, first_frame=refs[0] if refs else None,
            refs=refs[1:] or None)
    elif mode in ("text", "audio"):
        reply = await protocol_kernel.protocol_chat(
            acct, [{"role": "user", "content": prompt}])
        n["result"] = reply
        _save_canvas(doc)
        return {"node_id": n["id"], "mode": mode, "result": reply[:2000]}
    else:
        raise ValueError(f"节点类型 {n.get('type')} 不能触发生成")
    url = _find_url(r)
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
        o = {"id": _uid("n"), "type": "result", "title": "生成结果",
             "x": (n.get("x") or 0) + 520, "y": (n.get("y") or 0) + 40,
             "text": "", "media": n["media"], "result": n["result"],
             "history": []}
        w["nodes"].append(o)
        w["edges"].append({"from": n["id"], "to": o["id"]})
        outs = [o]
    _save_canvas(doc)
    return {"node_id": n["id"], "mode": mode, "account_id": acct["id"],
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
                "accounts": [{"id": a.get("id"), "label": a.get("label"),
                              "quota_text": a.get("quota_text"),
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
        acct = _pick(args.get("account_id"))
        if not acct:
            raise ValueError("没有可用账号")
        return await protocol_kernel.protocol_image(
            acct, args["prompt"], refs=args.get("refs") or None)
    if name == "video_generate":
        acct = _pick(args.get("account_id"))
        if not acct:
            raise ValueError("没有可用账号")
        return await protocol_kernel.protocol_video(
            acct, args["prompt"], first_frame=args.get("first_frame"),
            refs=args.get("refs") or None)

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
        n = {"id": _uid("n"), "type": t,
             "title": args.get("title") or t,
             "x": args.get("x", 160), "y": args.get("y", ROW_Y.get(t, 300)),
             "text": args.get("text") or "", "neg": "", "media": "",
             "result": "", "history": [],
             "mode": args.get("mode") or ("image" if t == "image" else "video"),
             "ratio": args.get("ratio") or "16:9",
             "res": args.get("res") or "720p",
             "dur": args.get("dur") or 15,
             "model": "muse-video", "count": 1}
        w.setdefault("nodes", []).append(n)
        _save_canvas(doc)
        return {"node": {k: n[k] for k in ("id", "type", "title", "x", "y")}}
    if name == "canvas_node_update":
        n = _node(w, args["node_id"])
        for f in ("title", "text", "neg", "mode", "ratio", "res", "dur",
                  "model", "x", "y"):
            if args.get(f) is not None:
                n[f] = args[f]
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
            for f in ("ratio", "res", "dur", "mode"):
                if args.get(f) is not None:
                    n[f] = args[f]
            c += 1
        _save_canvas(doc)
        return {"ok": True, "updated": c}
    if name == "canvas_arrange":
        col: dict[int, int] = {}
        for n in sorted(w.get("nodes", []),
                        key=lambda x: (ROW_Y.get(x.get("type"), 620),
                                       x.get("x") or 0)):
            y = ROW_Y.get(n.get("type"), 620)
            i = col.get(y, 0)
            n["x"] = 60 + i * (NODE_W.get(n.get("type"), 280) + 70)
            n["y"] = y
            col[y] = i + 1
        _save_canvas(doc)
        return {"ok": True, "nodes": len(w.get("nodes", []))}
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
