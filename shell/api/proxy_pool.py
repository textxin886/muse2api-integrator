"""代理池订阅解析：把订阅文本/链接解析成账号可用的代理 URL 清单。

支持形态（纯解析，不联网、不测速）：
- 每行一个 socks5:// / http:// / https:// URL
- Clash 订阅 YAML 的 proxies 段（name/type/server/port/username/password）
- base64 整包订阅（解码后递归解析）
- ss:// / vmess:// / trojan:// 仅识别并跳过（协议内核只走 socks/http，
  需本地转换层，不能直连的明确标注 unsupported，不假装可用）
"""
from __future__ import annotations

import base64
import re
import urllib.parse
from dataclasses import dataclass


@dataclass
class ProxyNode:
    name: str
    url: str            # socks5://user:pass@host:port 形态；不支持时为空
    supported: bool = True
    reason: str = ""


def _node_from_url(line: str) -> ProxyNode | None:
    p = urllib.parse.urlparse(line)
    scheme = p.scheme.lower()
    if scheme in ("ss", "vmess", "vless", "trojan", "hysteria2", "tuic"):
        name = urllib.parse.unquote(p.fragment or scheme)
        return ProxyNode(name, "", False,
                         f"{scheme} 需本地转换层，协议内核不能直连")
    if scheme not in ("socks5", "socks5h", "http", "https") or not p.hostname:
        return None
    name = urllib.parse.unquote(p.fragment or f"{p.hostname}:{p.port or ''}")
    url = urllib.parse.urlunparse(
        (scheme, p.netloc, "", "", "", ""))
    return ProxyNode(name, url)


def _parse_clash_yaml(text: str) -> list[ProxyNode]:
    nodes: list[ProxyNode] = []
    blocks = re.split(r"\n\s*-\s+", text)
    for block in blocks:
        def field(key: str) -> str:
            m = re.search(rf"(?:^|\n)\s*{key}:\s*['\"]?([^'\"\n,}}]+)", block)
            return m.group(1).strip() if m else ""
        name, typ = field("name"), field("type").lower()
        server, port = field("server"), field("port")
        if not server or not port:
            continue
        if typ in ("socks5", "socks"):
            scheme = "socks5"
        elif typ in ("http", "https"):
            scheme = typ
        else:
            nodes.append(ProxyNode(name or server, "", False,
                                   f"{typ or '未知'} 需本地转换层"))
            continue
        user, pw = field("username"), field("password")
        auth = ""
        if user:
            auth = urllib.parse.quote(user, safe="")
            if pw:
                auth += ":" + urllib.parse.quote(pw, safe="")
            auth += "@"
        nodes.append(ProxyNode(
            name or f"{server}:{port}",
            f"{scheme}://{auth}{server}:{port}"))
    return nodes


def parse_proxy_subscription(text: str) -> list[ProxyNode]:
    """订阅文本 → 节点清单（去重保序）。"""
    raw = (text or "").strip()
    if not raw:
        return []
    # base64 整包：无空格无冒号的长串尝试解码
    if re.fullmatch(r"[A-Za-z0-9+/=_-]+", raw) and len(raw) > 40:
        try:
            padded = raw + "=" * (-len(raw) % 4)
            decoded = base64.b64decode(padded).decode(errors="replace")
            if "://" in decoded:
                return parse_proxy_subscription(decoded)
        except Exception:
            pass
    nodes: list[ProxyNode] = []
    if "proxies:" in raw or ("server:" in raw and "port:" in raw):
        nodes.extend(_parse_clash_yaml(raw))
    for line in raw.splitlines():
        line = line.strip().strip(",")
        if "://" in line and not line.startswith("#"):
            node = _node_from_url(line)
            if node:
                nodes.append(node)
    seen, out = set(), []
    for n in nodes:
        key = (n.url, n.name)
        if key not in seen:
            seen.add(key)
            out.append(n)
    return out
