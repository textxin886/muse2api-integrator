"""自有账号池（全自研第 3 步）：账号导入/验活/额度/保活/代理搬回 shell。

数据文件 data/accounts.json，格式与上游 muse2api 兼容、不丢账号：
- 顶层为 list[dict]（上游 store 落盘格式），也兼容 {"accounts": [...]}
  包装（main 导出/清理脚本读法）；读到哪种写回哪种，包装里的其它键保留。
- 账号 dict 的未知字段原样保留（quota / video_* / proxy_status 等），
  本模块只增改自己负责的字段。
- 原子写（同目录临时文件 + fsync + os.replace）、权限 0600；
  文件损坏时抛错且绝不覆盖原文件。
- 每次操作都重新读盘再改再写：过渡期上游若还在写同一文件，
  不会用内存旧快照把对方的新账号冲掉。

联网路径：
- 验活：muse_protocol.auth_check（POST muse.ai/api/auth/check，
  cookie 鉴权），经账号自己的代理（opener 注入）。
- 保活：auth_check + muse_protocol.fetch_gateway_creds
  （wake + lease-vm 轮询 + hatch/token 唤醒 VM）；token 不落盘不返回。
- 额度：muse.ai 首页是 Next.js 应用，订阅/用量走 Server Action
  fetchSubscriptionAction：从首页引用的 /_next/static/*.js 里发现
  action id（也可由环境变量 MUSE_SUB_ACTION_ID 指定），POST / 带
  next-action 头、body [{"includeAgreement":true}]，响应为 RSC 文本，
  其中 subscription.usage 给周用量（percentUsed / resetsAt /
  quotaStatus），topupBalance/topupTotal 给额外额度。
  解析结果映射成上游 quota 形状 {plan, weekly_used_pct, weekly_reset,
  extra_left, extra_used_pct, extra_expires, checked_at} 并标注
  source="muse-subscription-action"；查不到不覆盖旧缓存。
  （上游旧路是无头浏览器打开 Settings 面板刮文本，本模块不用。）

脱敏：list_accounts/get_account 默认返回 public 视图——无 cookies、
代理密码只给 has_password、递归剔除 token/secret 类键。
export_accounts 含 cookie/代理明文，调用方必须先验管理密码
（与现 main.py 导出接口一致）。
"""
from __future__ import annotations

import asyncio
import copy
import json
import os
import re
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Optional

try:  # shell 以 `cd shell && uvicorn api.main:app` 运行
    from api import muse_protocol as mp
except ImportError:  # 直接在 api/ 目录内 import 时
    import muse_protocol as mp  # type: ignore[no-redef]

ROOT = Path(__file__).resolve().parents[2]          # integrator/
DEFAULT_ACCOUNTS_FILE = ROOT / "data" / "accounts.json"
NESTED_ACCOUNTS_FILE = ROOT / "data" / "data" / "accounts.json"

ESSENTIAL_COOKIES = ("hatch_sess",)
ONE_TAP_COOKIE = "__Host-hatch_one_tap"
DEVICE_COOKIE = "hatch_native_auth_device"
# 登录握手瞬时 cookie：落盘只会残留负有效期垃圾，导入/更新时剔除
EPHEMERAL_COOKIES = frozenset({
    "hatch_native_auth_csrf", "hatch_native_auth_state",
    "hatch_native_auth_temp", "hatch_native_auth_save_login",
    "hatch_native_auth_provider_sso",
    "hatch_native_auth_provider_disclosure",
    "hatch_native_auth_provider_completion",
    "oauth_csrf_token", "hatch_post_login_oauth_url",
})
VML_TTL = 2 * 86400            # hatch_vml 约 2 天寿命（无真实 expires 时估算）
QUOTA_SOURCE = "muse-subscription-action"
_PROXY_SCHEMES = ("http", "https", "socks5", "socks5h")
_SECRET_KEYS = frozenset({
    "cookies", "cookie_header", "cookie", "password", "passwd",
    "auth_token", "notary_token", "token", "access_token",
    "refresh_token", "secret", "api_key", "authorization",
})


class AccountError(RuntimeError):
    """账号池错误基类（消息不含 cookie/代理凭据）。"""


class AccountNotFound(AccountError):
    pass


class AccountStoreError(AccountError):
    """accounts.json 损坏/格式不对；原文件保持不动。"""


class AccountAuthError(AccountError):
    """会话已过期/被风控（对应 muse_protocol.NeedsAuth）。"""


class QuotaUnavailable(AccountError):
    """额度没读到有效数据；旧缓存未覆盖。"""


# ---------------------------------------------------------------- 基础工具
def _is_pos(v: Any) -> bool:
    try:
        return int(v) > 0
    except (TypeError, ValueError):
        return False


def parse_cookie_header(text: str) -> dict:
    out = {}
    for part in str(text or "").split(";"):
        if "=" in part:
            k, v = part.split("=", 1)
            if k.strip():
                out[k.strip()] = v.strip()
    return out


def clean_cookies(cookies: Optional[dict],
                  cookies_exp: Optional[dict] = None) -> tuple[dict, dict]:
    ck = {str(k): str(v) for k, v in (cookies or {}).items()
          if v and k not in EPHEMERAL_COOKIES}
    ce = {str(k): int(v) for k, v in (cookies_exp or {}).items()
          if _is_pos(v) and k not in EPHEMERAL_COOKIES}
    return ck, ce


def cookie_header_of(account: dict) -> str:
    cookies = account.get("cookies") or {}
    if cookies:
        return "; ".join(f"{k}={v}" for k, v in cookies.items() if v)
    return str(account.get("cookie_header") or "")


def account_expiry(cookies_exp: Optional[dict],
                   base_ts: Optional[int] = None) -> Optional[int]:
    """可用截止：hatch_vml 真实 expires 优先，否则锚点+2天估算，
    再与 hatch_sess 过期取较早者。"""
    ce = cookies_exp or {}
    if _is_pos(ce.get("hatch_vml")):
        exp: Optional[int] = int(ce["hatch_vml"])
    elif base_ts:
        exp = int(base_ts) + VML_TTL
    else:
        vals = [int(v) for v in ce.values() if _is_pos(v)]
        exp = min(vals) if vals else None
    if _is_pos(ce.get("hatch_sess")):
        sess = int(ce["hatch_sess"])
        exp = min(exp, sess) if exp is not None else sess
    return exp


def _one_tap_due(cookies: dict, cookies_exp: dict, now: int) -> bool:
    """免密续签窗口提示（仅供前端展示，本模块不执行续签）。"""
    if not cookies.get(ONE_TAP_COOKIE):
        return False
    ce = cookies_exp or {}
    ot = ce.get(ONE_TAP_COOKIE)
    if _is_pos(ot) and int(ot) <= now:
        return False
    if not cookies.get("hatch_sess"):
        return True
    for name, threshold in (("hatch_sess", 15 * 86400),
                            (DEVICE_COOKIE, 15 * 86400),
                            (ONE_TAP_COOKIE, 30 * 86400)):
        v = ce.get(name)
        if _is_pos(v) and int(v) - now < threshold:
            return True
    return False


# ---------------------------------------------------------------- 代理字段
def normalize_proxy(value: Any) -> Optional[dict]:
    """归一代理为上游存储形状 {server, username, password} 或 None。

    接受 None/""（清除）、完整 URL 字符串、{server: 完整URL}、
    {server, username, password}。server 里的凭据拆到独立字段，
    server 归一为 scheme://host:port（缺省端口：socks 1080、
    http 80、https 443，与上游落盘一致）。
    """
    if value is None or value == "" or value == {}:
        return None
    if isinstance(value, str):
        value = {"server": value}
    if not isinstance(value, dict):
        raise AccountError("代理格式不对，应为 socks5h://用户:密码@主机:端口")
    server = str(value.get("server") or "").strip()
    if not server:
        return None
    username = str(value.get("username") or "")
    password = str(value.get("password") or "")
    try:
        x = urllib.parse.urlsplit(server)
        scheme = (x.scheme or "").lower()
        if scheme not in _PROXY_SCHEMES or not x.hostname \
                or x.path not in ("", "/") or x.query or x.fragment \
                or any(c.isspace() for c in server):
            raise ValueError
        port = x.port or (1080 if scheme.startswith("socks")
                          else 443 if scheme == "https" else 80)
        if not 1 <= port <= 65535:
            raise ValueError
        if x.username is not None:      # URL 里粘的凭据优先
            username = urllib.parse.unquote(x.username)
            password = urllib.parse.unquote(x.password or "")
    except ValueError:
        raise AccountError(
            "代理地址格式不对，应为 socks5h://用户:密码@主机:端口") from None
    host = x.hostname
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    return {"server": f"{scheme}://{host}:{port}",
            "username": username, "password": password}


def proxy_url_of(account_or_proxy: Any) -> str:
    """含凭据的完整代理 URL（仅服务端内部用，勿返回前端/写日志）。"""
    pr = (account_or_proxy.get("proxy")
          if isinstance(account_or_proxy, dict)
          and "proxy" in account_or_proxy else account_or_proxy)
    if not pr:
        return ""
    if isinstance(pr, str):
        return pr.strip()
    if not isinstance(pr, dict):
        return ""
    server = str(pr.get("server") or "").strip()
    if not server:
        return ""
    user, pw = str(pr.get("username") or ""), str(pr.get("password") or "")
    if user and "@" not in server:
        x = urllib.parse.urlsplit(
            server if "://" in server else "socks5h://" + server)
        netloc = (urllib.parse.quote(user, safe="") + ":"
                  + urllib.parse.quote(pw, safe="") + "@"
                  + (x.hostname or "") + (f":{x.port}" if x.port else ""))
        return urllib.parse.urlunsplit((x.scheme, netloc, "", "", ""))
    return server


def mask_proxy(value: Any) -> str:
    """脱敏代理：scheme://用户:***@主机:端口（无凭据则不带 @）。"""
    url = proxy_url_of(value) if not isinstance(value, str) else value
    if not url:
        return ""
    try:
        x = urllib.parse.urlsplit(url)
        if not x.hostname:
            return "***"
        cred = f"{urllib.parse.unquote(x.username)}:***@" if x.username else ""
        return (f"{x.scheme}://{cred}{x.hostname}"
                + (f":{x.port}" if x.port else ""))
    except Exception:
        return "***"


def public_proxy(proxy: Any) -> Optional[dict]:
    try:
        pr = normalize_proxy(proxy)
    except AccountError:
        return {"server": "***", "username": "", "has_password": False}
    if not pr:
        return None
    return {"server": pr["server"], "username": pr["username"],
            "has_password": bool(pr["password"])}


def _scrub(obj: Any) -> Any:
    """递归剔除密钥类键（public 视图兜底，未知字段也不漏）。"""
    if isinstance(obj, dict):
        return {k: _scrub(v) for k, v in obj.items()
                if str(k).lower() not in _SECRET_KEYS}
    if isinstance(obj, list):
        return [_scrub(v) for v in obj]
    return obj


def public_account(account: dict, now: Optional[int] = None) -> dict:
    """脱敏视图：与上游 list_accounts 字段兼容（前端/console 直接可用）。"""
    now = int(time.time() if now is None else now)
    item = _scrub(copy.deepcopy(
        {k: v for k, v in account.items() if k != "proxy"}))
    cookies = account.get("cookies") or {}
    ce = account.get("cookies_exp") or {}
    item["proxy"] = public_proxy(account.get("proxy"))
    item["proxy_masked"] = mask_proxy(account)
    item["cookie_count"] = len(cookies)
    item["essential_ok"] = all(cookies.get(n) for n in ESSENTIAL_COOKIES)
    if _is_pos(ce.get("hatch_vml")) or _is_pos(ce.get("hatch_sess")):
        item["expires_at"] = account_expiry(
            ce, account.get("expiry_anchor") or account.get("created_at"))
    for field, cookie in (("vml_expires_at", "hatch_vml"),
                          ("sess_expires_at", "hatch_sess"),
                          ("onetap_expires_at", ONE_TAP_COOKIE),
                          ("device_expires_at", DEVICE_COOKIE)):
        item[field] = int(ce[cookie]) if _is_pos(ce.get(cookie)) else None
    item["expires_estimated"] = not _is_pos(ce.get("hatch_vml"))
    item["one_tap_ready"] = bool(cookies.get(ONE_TAP_COOKIE)) and (
        not _is_pos(ce.get(ONE_TAP_COOKIE))
        or int(ce[ONE_TAP_COOKIE]) > now)
    item["one_tap_due"] = _one_tap_due(cookies, ce, now)
    until = int(account.get("video_cooldown_until") or 0)
    item["video_cooldown_until"] = until if until > now else None
    item["video_cooldown_left"] = max(0, until - now)
    if until <= now:
        item["video_cooldown_reason"] = ""
        item["video_cooldown_kind"] = ""
    for f in ("image_cooldown_until", "quota_cooldown_until"):
        u = int(account.get(f) or 0)
        item[f] = u if u > now else None
    return item


def redact_account(account: dict) -> dict:
    return public_account(account)


# ---------------------------------------------------------------- 额度解析
def _fmt_reset(ts: float) -> tuple[Optional[int], str]:
    secs = int(round(ts / 1000)) if ts > 1e11 else int(round(ts))
    if secs <= 1_000_000_000:
        return None, ""
    return secs, datetime.fromtimestamp(secs).strftime("%Y-%m-%d %H:%M")


def _num(v: Any) -> Optional[float]:
    return float(v) if isinstance(v, (int, float)) and v == v else None


def _str(v: Any) -> str:
    return str(v).strip() if isinstance(v, str) else ""


def _map_subscription(node: Any) -> Optional[dict]:
    """subscription 节点 → 上游 quota 形状；不是订阅节点返回 None。"""
    if not isinstance(node, dict):
        return None
    s = node.get("subscription") if isinstance(
        node.get("subscription"), dict) else node
    usage = s.get("usage")
    if not isinstance(usage, dict) or not any(
            k in usage for k in ("state", "percentUsed", "percent_used",
                                 "quotaStatus", "quota_status")):
        return None
    state = _str(usage.get("state"))
    qstatus = _str(usage.get("quotaStatus") or usage.get("quota_status"))
    pct_raw = _num(usage.get("percentUsed", usage.get("percent_used")))
    if state == "UNLIMITED":
        weekly_pct: Optional[int] = None
    elif pct_raw is not None:
        weekly_pct = int(round(max(0.0, min(100.0, pct_raw))))
    elif qstatus == "DEPLETED":
        weekly_pct = 100
    else:
        weekly_pct = None
    tier = s.get("tier") if isinstance(s.get("tier"), dict) else {}
    plan = (_str(s.get("usageRowLabel") or s.get("usage_row_label"))
            or _str(tier.get("name"))
            or {"PAID": "订阅版", "COMPLIMENTARY": "赠送版",
                "FREE": "免费版"}.get(
                    _str(s.get("subscriptionType")
                         or s.get("subscription_type")), "基础额度"))
    footer = _str(s.get("statusSubtitle") or s.get("status_subtitle")
                  or s.get("usageRowFooter") or s.get("usage_row_footer"))
    resets = _num(usage.get("resetsAt", usage.get("resets_at")))
    reset_at, reset_text = _fmt_reset(resets) if resets else (None, "")
    quota: dict[str, Any] = {
        "plan": plan,
        "weekly_used_pct": weekly_pct,
        "weekly_reset": reset_text or footer,
        "weekly_reset_at": reset_at,
        "weekly_reset_text": footer,
        "quota_status": qstatus,
        "usage_state": state,
        "unlimited": state == "UNLIMITED",
        "extra_left": "",
        "extra_used_pct": None,
        "extra_expires": "",
        "found": True,
        "source": QUOTA_SOURCE,
    }
    topup_label = _str(s.get("topupRowValueLabel")
                       or s.get("topup_row_value_label"))
    balance = _num(s.get("topupBalance", s.get("topup_balance")))
    total = _num(s.get("topupTotal", s.get("topup_total")))
    if topup_label or (total is not None and total > 0) or balance:
        quota["extra_label"] = (
            _str(s.get("topupRowLabel") or s.get("topup_row_label"))
            or "额外的使用额度")
        quota["extra_left"] = topup_label or (
            f"{balance:g}" if balance is not None else "")
        quota["extra_balance"] = balance
        quota["extra_total"] = total
        if total and total > 0 and balance is not None:
            quota["extra_used_pct"] = int(round(max(
                0.0, min(100.0, (total - balance) / total * 100))))
        quota["extra_expires"] = "never"   # 额外额度不过期
    return quota


def _find_subscription(obj: Any, depth: int = 0) -> Optional[dict]:
    if depth > 6:
        return None
    found = _map_subscription(obj)
    if found:
        return found
    children = (obj.values() if isinstance(obj, dict)
                else obj if isinstance(obj, list) else [])
    for child in children:
        found = _find_subscription(child, depth + 1)
        if found:
            return found
    return None


def parse_subscription_response(body: str) -> Optional[dict]:
    """解析 Server Action 的 RSC 文本（逐行找 JSON）或纯 JSON 响应。"""
    for line in str(body or "").splitlines():
        start = min((i for i in (line.find("{"), line.find("["))
                     if i >= 0), default=-1)
        if start < 0:
            continue
        try:
            value = json.loads(line[start:])
        except ValueError:
            continue
        found = _find_subscription(value)
        if found:
            return found
    return None


def extract_subscription_action_id(script_text: str) -> Optional[str]:
    """从前端 JS 里找 fetchSubscriptionAction 对应的 action id。"""
    needle = "fetchSubscriptionAction"
    pos = script_text.find(needle)
    if pos < 0:
        return None
    window = script_text[max(0, pos - 400):pos]
    ref = window.rfind("createServerReference")
    if ref >= 0:
        window = window[ref:]
    for part in reversed(re.split(r'["\']', window)):
        if 32 <= len(part) <= 64 and re.fullmatch(r"[0-9a-fA-F]+", part):
            return part
    return None


# ---------------------------------------------------------------- 账号池
def _default_opener(proxy_url: str):
    """按账号代理建 opener；SOCKS 复用 protocol_kernel 的实现。"""
    if not proxy_url:
        return None
    try:
        from api import protocol_kernel
        return protocol_kernel._opener(proxy_url)
    except Exception:
        if proxy_url.startswith(("socks5://", "socks5h://")):
            raise AccountError("SOCKS 代理 opener 不可用（protocol_kernel 未加载）")
        return urllib.request.build_opener(urllib.request.ProxyHandler(
            {"http": proxy_url, "https": proxy_url}))


class AccountPool:
    """data/accounts.json 的自有账号池。同步核心 + async 包装。

    可注入依赖便于离线测试：opener_factory(proxy_url)->opener、
    auth_check_fn / fetch_creds_fn（签名同 muse_protocol）、
    http_fetch(method,url,cookie_header,proxy_url,headers,data,timeout)
    -> (status, text)、now_fn()->epoch。
    """

    def __init__(self, path: str | Path | None = None, *,
                 opener_factory: Optional[Callable] = None,
                 auth_check_fn: Optional[Callable] = None,
                 fetch_creds_fn: Optional[Callable] = None,
                 http_fetch: Optional[Callable] = None,
                 now_fn: Callable[[], float] = time.time):
        if path:
            self.path = Path(path)
        elif os.environ.get("MUSE_ACCOUNTS_FILE"):
            self.path = Path(os.environ["MUSE_ACCOUNTS_FILE"])
        elif not DEFAULT_ACCOUNTS_FILE.is_file() \
                and NESTED_ACCOUNTS_FILE.is_file():
            self.path = NESTED_ACCOUNTS_FILE   # 兼容 data/data 布局
        else:
            self.path = DEFAULT_ACCOUNTS_FILE
        self._opener_factory = opener_factory or _default_opener
        self._auth_check = auth_check_fn or mp.auth_check
        self._fetch_creds = fetch_creds_fn or mp.fetch_gateway_creds
        self._http_fetch = http_fetch
        self._now = now_fn
        self._lock = threading.RLock()
        self._action_id: Optional[str] = None
        try:
            cache = self.path.parent / "quota-action.json"
            self._action_id = json.loads(
                cache.read_text(encoding="utf-8")).get("action_id") or None
        except Exception:
            pass
        # 旁聊清理执行器预留：callable(account_id, label, dry_run)
        self.cleanup_runner: Optional[Callable] = None

    # ---- 落盘 ----
    def _load(self) -> tuple[list[dict], Optional[dict]]:
        """返回 (accounts, wrapper)；wrapper 非 None 表示顶层是 dict 包装。"""
        if not self.path.is_file():
            return [], None
        try:
            raw = self.path.read_text(encoding="utf-8")
        except OSError as e:
            raise AccountStoreError(f"读 accounts.json 失败：{e}") from e
        if not raw.strip():
            return [], None
        try:
            data = json.loads(raw)
        except ValueError as e:
            raise AccountStoreError(
                "accounts.json 不是合法 JSON，未覆盖原文件") from e
        if isinstance(data, dict):
            accounts = data.get("accounts")
            if not isinstance(accounts, list):
                raise AccountStoreError(
                    "accounts.json 顶层 dict 缺 accounts 列表，未覆盖")
            wrapper: Optional[dict] = data
        elif isinstance(data, list):
            accounts, wrapper = data, None
        else:
            raise AccountStoreError("accounts.json 顶层应为列表，未覆盖")
        if not all(isinstance(a, dict) for a in accounts):
            raise AccountStoreError("accounts.json 含非对象账号条目，未覆盖")
        return accounts, wrapper

    def _save(self, accounts: list[dict],
              wrapper: Optional[dict]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        if wrapper is not None:
            wrapper = {**wrapper, "accounts": accounts}
            payload: Any = wrapper
        else:
            payload = accounts
        fd, tmp = tempfile.mkstemp(dir=str(self.path.parent),
                                   prefix=".accounts-", suffix=".tmp")
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False, indent=1)
                f.write("\n")
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.path)
            try:
                os.chmod(self.path, 0o600)
            except OSError:
                pass
            try:  # 目录 fsync，防断电丢 rename（尽力而为）
                dfd = os.open(str(self.path.parent), os.O_RDONLY)
                try:
                    os.fsync(dfd)
                finally:
                    os.close(dfd)
            except OSError:
                pass
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)

    def _transact(self, fn: Callable[[list[dict]], Any]) -> Any:
        with self._lock:
            accounts, wrapper = self._load()
            result, dirty = fn(accounts)
            if dirty:
                self._save(accounts, wrapper)
            return result

    @staticmethod
    def _find(accounts: list[dict], aid: str) -> Optional[dict]:
        return next((a for a in accounts if a.get("id") == aid), None)

    def _require(self, accounts: list[dict], aid: str) -> dict:
        acc = self._find(accounts, aid)
        if acc is None:
            raise AccountNotFound("账号不存在")
        return acc

    # ---- 读 ----
    def list_accounts(self, public: bool = True) -> list[dict]:
        with self._lock:
            accounts, _ = self._load()
        now = int(self._now())
        if public:
            return [public_account(a, now) for a in accounts]
        return copy.deepcopy(accounts)

    def get_account(self, aid: str, public: bool = True) -> Optional[dict]:
        with self._lock:
            accounts, _ = self._load()
        acc = self._find(accounts, aid)
        if acc is None:
            return None
        return (public_account(acc, int(self._now())) if public
                else copy.deepcopy(acc))

    def get_raw(self, aid: str) -> Optional[dict]:
        """含 cookie 的原始记录，仅服务端内部用。"""
        return self.get_account(aid, public=False)

    # ---- 增删改 ----
    def _new_account(self, body: dict, taken_ids: set) -> dict:
        cookies = body.get("cookies") or {}
        if not cookies and body.get("cookie_header"):
            cookies = parse_cookie_header(str(body["cookie_header"]))
        exp_in = body.get("cookies_exp") or body.get("expires") or {}
        cookies, cookies_exp = clean_cookies(cookies, exp_in)
        if not cookies:
            raise AccountError("未解析到 cookie")
        now = int(self._now())
        aid = str(body.get("id") or "")
        if not aid or aid in taken_ids:
            aid = uuid.uuid4().hex[:12]
            while aid in taken_ids:
                aid = uuid.uuid4().hex[:12]
        acc = copy.deepcopy(body)          # 未知字段保留（导入恢复用）
        acc.pop("cookie_header", None)
        acc.pop("expires", None)
        acc.update({
            "id": aid,
            "label": str(body.get("label") or aid),
            "cookies": cookies,
            "cookies_exp": cookies_exp,
            "expires_at": account_expiry(cookies_exp, now),
            "expiry_anchor": body.get("expiry_anchor"),
            "enabled": bool(body.get("enabled", True)),
            "created_at": int(body.get("created_at") or now),
            "last_used": body.get("last_used"),
            "last_keepalive": body.get("last_keepalive"),
            "use_count": int(body.get("use_count") or 0),
            "ok": body.get("ok"),
            "note": str(body.get("note") or ""),
            "synced_at": body.get("synced_at"),
        })
        if "proxy" in body:
            acc["proxy"] = normalize_proxy(body.get("proxy"))
        return acc

    def add_account(self, body: dict) -> dict:
        """新增账号（body 同上游 POST /admin/accounts），返回 public 视图。"""
        def fn(accounts):
            acc = self._new_account(
                body or {}, {a.get("id") for a in accounts})
            accounts.append(acc)
            return public_account(acc, int(self._now())), True
        return self._transact(fn)

    def update_account(self, aid: str, patch: dict) -> dict:
        """改账号：label/enabled/note/ok/cookies/cookies_exp/proxy 等，
        未知字段透传保留；id 不可改。代理变更会重置验活状态。"""
        patch = dict(patch or {})
        if "id" in patch and patch["id"] != aid:
            raise AccountError("账号 id 不可修改")
        patch.pop("id", None)

        def fn(accounts):
            acc = self._require(accounts, aid)
            now = int(self._now())
            if "cookies" in patch or "cookie_header" in patch:
                cookies = patch.pop("cookies", None) or {}
                if not cookies and patch.get("cookie_header"):
                    cookies = parse_cookie_header(
                        str(patch.pop("cookie_header")))
                else:
                    patch.pop("cookie_header", None)
                exp_in = patch.pop("cookies_exp", None)
                if exp_in is None:
                    exp_in = patch.pop("expires", None)
                else:
                    patch.pop("expires", None)
                cookies, cookies_exp = clean_cookies(
                    cookies, exp_in if exp_in is not None
                    else acc.get("cookies_exp"))
                if not cookies:
                    raise AccountError("未解析到 cookie")
                acc["cookies"] = cookies
                acc["cookies_exp"] = cookies_exp
                acc["expiry_anchor"] = now
                acc["expires_at"] = account_expiry(cookies_exp, now)
            elif patch.get("cookies_exp") is not None \
                    or patch.get("expires") is not None:
                exp_in = patch.pop("cookies_exp", None)
                if exp_in is None:
                    exp_in = patch.pop("expires", None)
                else:
                    patch.pop("expires", None)
                _, cookies_exp = clean_cookies(None, exp_in)
                acc["cookies_exp"] = cookies_exp
                acc["expires_at"] = account_expiry(
                    cookies_exp,
                    acc.get("expiry_anchor") or acc.get("created_at"))
            if "proxy" in patch:
                new_proxy = normalize_proxy(patch.pop("proxy"))
                if new_proxy != normalize_proxy(acc.get("proxy")):
                    acc["proxy"] = new_proxy
                    acc.update(ok=None, checked_at=0, proxy_status={},
                               synced_at=0, note="代理已修改，请重新测试")
                else:
                    acc["proxy"] = new_proxy
            if "label" in patch:
                patch["label"] = str(patch["label"] or acc.get("label")
                                     or aid)
            if "enabled" in patch:
                patch["enabled"] = bool(patch["enabled"])
            for k, v in patch.items():
                if v is not None or k == "ok":
                    acc[k] = v
            return public_account(acc, now), True
        return self._transact(fn)

    patch_account = update_account

    def update_cookies(self, aid: str, cookies: dict,
                       expires: Optional[dict] = None) -> dict:
        """补新会话 cookie（重登后）：重置有效期锚点与验活状态。"""
        patch: dict[str, Any] = {"cookies": cookies, "ok": None,
                                 "note": "已更新 cookie"}
        if expires:
            patch["cookies_exp"] = expires
        return self.update_account(aid, patch)

    def set_proxy(self, aid: str, proxy: Any) -> dict:
        return self.update_account(aid, {"proxy": proxy})

    bind_proxy = set_proxy

    def delete_account(self, aid: str) -> bool:
        def fn(accounts):
            before = len(accounts)
            accounts[:] = [a for a in accounts if a.get("id") != aid]
            return len(accounts) != before, len(accounts) != before
        return self._transact(fn)

    def clear_cooldown(self, aid: str) -> dict:
        return self.update_account(aid, {
            "video_cooldown_until": 0, "video_cooldown_reason": "",
            "video_cooldown_kind": "", "video_quota_streak": 0,
            "image_cooldown_until": 0, "image_cooldown_reason": "",
            "quota_cooldown_until": 0, "quota_cooldown_reason": "",
            "quota_streak": 0,
            "video_cooldown_cleared_at": int(self._now())})

    # ---- 导入 / 导出 ----
    def export_accounts(self, ids: Optional[list] = None,
                        redacted: bool = False) -> dict:
        """导出（默认含 cookie/代理明文，调用方须先验管理密码）。"""
        with self._lock:
            accounts, _ = self._load()
        if ids:
            wanted = set(ids)
            accounts = [a for a in accounts if a.get("id") in wanted]
        now = int(self._now())
        return {"app": "muse2api-integrator", "version": 1,
                "exported_at": now,
                "accounts": [public_account(a, now) if redacted
                             else copy.deepcopy(a) for a in accounts]}

    def import_accounts(self, data: Any) -> dict:
        """合并导入：同 id / 同 hatch_sess / 同标签更新现有，否则新增；
        文件内重复与无 cookie 条目跳过，单条失败不影响其余。"""
        incoming: Any = data
        if isinstance(data, dict):
            incoming = ((data.get("data") or {}).get("accounts")
                        or data.get("accounts") or [])
        if not isinstance(incoming, list) or not incoming:
            raise AccountError("导入文件里没有账号")
        result = {"ok": True, "added": 0, "updated": 0,
                  "skipped": 0, "failed": []}

        def fn(accounts):
            seen = set()
            for item in incoming:
                if not isinstance(item, dict):
                    result["skipped"] += 1
                    continue
                cookies = item.get("cookies") or {}
                if not cookies and item.get("cookie_header"):
                    cookies = parse_cookie_header(
                        str(item["cookie_header"]))
                label = str(item.get("label") or "").strip()
                key = (label.lower(), cookies.get("hatch_sess", ""))
                if not cookies or key in seen:
                    result["skipped"] += 1
                    continue
                seen.add(key)
                target = None
                if item.get("id"):
                    target = self._find(accounts, str(item["id"]))
                if target is None and cookies.get("hatch_sess"):
                    target = next(
                        (a for a in accounts
                         if (a.get("cookies") or {}).get("hatch_sess")
                         == cookies["hatch_sess"]), None)
                if target is None and label:
                    target = next(
                        (a for a in accounts
                         if str(a.get("label") or "").lower()
                         == label.lower()), None)
                try:
                    if target is not None:
                        # 先校验代理再改 target，避免单条失败半更新落盘
                        new_proxy = (normalize_proxy(item["proxy"])
                                     if item.get("proxy") else None)
                        now = int(self._now())
                        ck, ce = clean_cookies(
                            cookies, item.get("cookies_exp")
                            or item.get("expires")
                            or target.get("cookies_exp"))
                        target["cookies"] = ck
                        target["cookies_exp"] = ce
                        target["expiry_anchor"] = now
                        target["expires_at"] = account_expiry(ce, now)
                        if label:
                            target["label"] = label
                        if "enabled" in item:
                            target["enabled"] = bool(item["enabled"])
                        if new_proxy is not None:
                            target["proxy"] = new_proxy
                        result["updated"] += 1
                    else:
                        accounts.append(self._new_account(
                            {**item, "cookies": cookies},
                            {a.get("id") for a in accounts}))
                        result["added"] += 1
                except Exception as e:  # 单条失败继续其余
                    result["failed"].append(
                        {"label": label, "error": str(e)[:200]})
            return result, bool(result["added"] or result["updated"])
        return self._transact(fn)

    # ---- 联网：验活 / 额度 / 保活 ----
    def _safe_error(self, exc: BaseException, account: dict) -> str:
        text = str(exc) or type(exc).__name__
        secrets = [str(v) for v in (account.get("cookies") or {}).values()
                   if v]
        url = proxy_url_of(account)
        if url:
            secrets.append(url)
            pw = urllib.parse.urlsplit(url).password
            if pw:
                secrets.append(urllib.parse.unquote(pw))
        for s in secrets:
            if s:
                text = text.replace(s, "***")
        return text[:300]

    def _mark(self, aid: str, **fields: Any) -> None:
        def fn(accounts):
            acc = self._find(accounts, aid)
            if acc is None:
                return None, False
            acc.update(fields)
            return None, True
        self._transact(fn)

    def _opener_for(self, account: dict):
        return self._opener_factory(proxy_url_of(account))

    def test_account(self, aid: str, *, with_lease: bool = False) -> dict:
        """验活：auth/check（+可选 lease 证明 VM 可分配）。
        返回 {ok, message, checked_at, account(public)}；
        网络瞬时失败 ok=False 且 transient=True，不改账号原状态。"""
        acc = self.get_raw(aid)
        if acc is None:
            raise AccountNotFound("账号不存在")
        cookie = cookie_header_of(acc)
        now = int(self._now())
        if not cookie:
            self._mark(aid, ok=False, note="该账号没有 cookie",
                       checked_at=now)
            return {"ok": False, "message": "该账号没有 cookie",
                    "checked_at": now, "account": self.get_account(aid)}
        try:
            ok = self._auth_check(cookie, opener=self._opener_for(acc))
        except mp.NeedsAuth as e:
            msg = self._safe_error(e, acc)
            self._mark(aid, ok=False, note=msg, checked_at=now)
            return {"ok": False, "message": msg, "checked_at": now,
                    "account": self.get_account(aid)}
        except Exception as e:
            return {"ok": False, "transient": True,
                    "message": f"验活请求失败：{self._safe_error(e, acc)}",
                    "checked_at": now, "account": self.get_account(aid)}
        if not ok:
            self._mark(aid, ok=False, note="Muse 会话未登录",
                       checked_at=now)
            return {"ok": False, "message": "Muse 会话未登录",
                    "checked_at": now, "account": self.get_account(aid)}
        result: dict[str, Any] = {"ok": True, "message": "会话有效",
                                  "checked_at": now}
        if with_lease:
            try:
                creds = self._fetch_creds(
                    cookie, opener=self._opener_for(acc),
                    sleep=time.sleep)
                result["lease"] = {"vm_id": creds.vm_id,
                                   "gateway_url": creds.gateway_url}
                result["message"] = "会话有效，VM 可分配"
            except mp.NeedsAuth as e:
                msg = self._safe_error(e, acc)
                self._mark(aid, ok=False, note=msg, checked_at=now)
                return {"ok": False, "message": msg, "checked_at": now,
                        "account": self.get_account(aid)}
            except Exception as e:
                result.update(
                    ok=False, transient=True,
                    message=f"会话有效但 VM 未分配："
                            f"{self._safe_error(e, acc)}")
                self._mark(aid, ok=True, note="会话有效，VM 暂未分配",
                           checked_at=now)
                result["account"] = self.get_account(aid)
                return result
        self._mark(aid, ok=True, note=result["message"], checked_at=now)
        result["account"] = self.get_account(aid)
        return result

    verify_account = test_account

    def _fetch_text(self, method: str, url: str, cookie: str,
                    account: dict, headers: Optional[dict] = None,
                    data: Optional[bytes] = None,
                    timeout: float = 20) -> tuple[int, str]:
        if self._http_fetch is not None:
            return self._http_fetch(method, url, cookie,
                                    proxy_url_of(account),
                                    headers or {}, data, timeout)
        req_headers = {**mp.muse_headers(cookie), **(headers or {})}
        req = urllib.request.Request(url, data=data, method=method,
                                     headers=req_headers)
        opener = self._opener_for(account)
        open_fn = opener.open if opener is not None \
            else urllib.request.urlopen
        try:
            with open_fn(req, timeout=timeout) as r:
                return r.status, r.read().decode(errors="replace")
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode(errors="replace")

    def _discover_action_id(self, cookie: str,
                            account: dict) -> Optional[str]:
        status, html = self._fetch_text(
            "GET", mp.MUSE_ORIGIN + "/", cookie, account)
        if status in (401, 403):
            raise AccountAuthError("Muse 登录已过期或被风控拦截")
        paths: list[str] = []
        for m in re.finditer(r"/_next/static/[^\"' ]+\.js", html):
            if m.group(0) not in paths:
                paths.append(m.group(0))
            if len(paths) >= 120:
                break
        from concurrent.futures import ThreadPoolExecutor
        def probe(path):
            try:
                _, js = self._fetch_text(
                    "GET", mp.MUSE_ORIGIN + path, cookie, account)
                return extract_subscription_action_id(js)
            except Exception:
                return None
        with ThreadPoolExecutor(max_workers=8) as ex:
            for action_id in ex.map(probe, paths):
                if action_id:
                    return action_id
        return None

    def _post_subscription(self, cookie: str, account: dict,
                           action_id: str) -> Optional[dict]:
        status, body = self._fetch_text(
            "POST", mp.MUSE_ORIGIN + "/", cookie, account,
            headers={"Accept": "text/x-component",
                     "Content-Type": "text/plain;charset=UTF-8",
                     "next-action": action_id},
            data=b'[{"includeAgreement":true}]')
        if status in (401, 403):
            raise AccountAuthError("Muse 登录已过期或被风控拦截")
        if not 200 <= status < 300:
            return None
        return parse_subscription_response(body)

    def fetch_quota(self, account: dict) -> dict:
        """只取额度不落盘（account 为原始记录）；来源见模块 docstring。"""
        cookie = cookie_header_of(account)
        if not cookie:
            raise AccountError("该账号没有 cookie")
        action_id = (os.environ.get("MUSE_SUB_ACTION_ID")
                     or self._action_id)
        quota = None
        if action_id:
            quota = self._post_subscription(cookie, account, action_id)
        if quota is None:      # id 可能随前端发版变化，重新发现一次
            fresh = self._discover_action_id(cookie, account)
            if fresh and fresh != action_id:
                self._action_id = fresh
                try:
                    (self.path.parent / "quota-action.json").write_text(
                        json.dumps({"action_id": fresh}), encoding="utf-8")
                except OSError:
                    pass
                quota = self._post_subscription(cookie, account, fresh)
        if quota is None:
            # 已知 action id 兜底（协议事实，前端发版后靠上面重新发现更新）
            quota = self._post_subscription(
                cookie, account,
                "40e0249eeae158685b6a8d0c3b203f53dd4f2c7d63")
        if quota is None:
            raise QuotaUnavailable(
                "额度未读到有效数据（订阅接口无响应或格式变化）；"
                "旧缓存未覆盖")
        quota["checked_at"] = int(self._now())
        return quota

    def refresh_quota(self, aid: str) -> dict:
        """验活后刷额度并缓存到账号记录，返回 quota dict。
        失败抛 AccountAuthError/QuotaUnavailable，旧缓存不覆盖。"""
        acc = self.get_raw(aid)
        if acc is None:
            raise AccountNotFound("账号不存在")
        cookie = cookie_header_of(acc)
        if not cookie:
            raise AccountError("该账号没有 cookie")
        now = int(self._now())
        try:
            ok = self._auth_check(cookie, opener=self._opener_for(acc))
        except mp.NeedsAuth as e:
            msg = self._safe_error(e, acc)
            self._mark(aid, ok=False, note=msg, checked_at=now)
            raise AccountAuthError(msg) from e
        except Exception as e:
            raise QuotaUnavailable(
                f"额度查询失败：{self._safe_error(e, acc)}") from e
        if not ok:
            self._mark(aid, ok=False, note="Muse 会话未登录",
                       checked_at=now)
            raise AccountAuthError("Muse 会话未登录")
        try:
            quota = self.fetch_quota(acc)
        except AccountAuthError as e:
            self._mark(aid, ok=False, note=str(e), checked_at=now)
            raise
        except QuotaUnavailable:
            self._mark(aid, ok=True, checked_at=now)
            raise
        except Exception as e:
            self._mark(aid, ok=True, checked_at=now)
            raise QuotaUnavailable(
                f"额度查询失败：{self._safe_error(e, acc)}") from e
        # 同步旧顶层字段，兼容只读 plan/extra_left/weekly_used_pct 的旧代码
        self._mark(aid, ok=True, checked_at=now, quota=quota,
                   plan=quota.get("plan"),
                   extra_left=quota.get("extra_left"),
                   weekly_used_pct=quota.get("weekly_used_pct"))
        return quota

    def keepalive(self, aid: Optional[str] = None, *,
                  lease: bool = True, rounds: int = 14) -> dict:
        """保活：auth/check + wake/lease 唤醒 VM（fetch_gateway_creds）。
        aid 为空则对全部启用账号逐个保活并汇总。"""
        if aid is None:
            results = [self.keepalive(a["id"], lease=lease,
                                      rounds=rounds)
                       for a in self.list_accounts()
                       if a.get("enabled", True)]
            succeeded = sum(1 for r in results if r["ok"])
            return {"ok": succeeded == len(results),
                    "total": len(results), "succeeded": succeeded,
                    "failed": len(results) - succeeded,
                    "results": results}
        acc = self.get_raw(aid)
        if acc is None:
            raise AccountNotFound("账号不存在")
        cookie = cookie_header_of(acc)
        now = int(self._now())
        base = {"account_id": aid, "label": acc.get("label") or aid,
                "checked_at": now}
        if not cookie:
            self._mark(aid, ok=False, note="该账号没有 cookie",
                       checked_at=now)
            return {**base, "ok": False, "message": "该账号没有 cookie"}
        try:
            ok = self._auth_check(cookie, opener=self._opener_for(acc))
            if not ok:
                raise mp.NeedsAuth("Muse 会话未登录")
            lease_info = None
            if lease:
                creds = self._fetch_creds(
                    cookie, opener=self._opener_for(acc),
                    rounds=rounds, sleep=time.sleep)
                lease_info = {"vm_id": creds.vm_id,
                              "gateway_url": creds.gateway_url}
        except mp.NeedsAuth as e:
            msg = self._safe_error(e, acc)
            self._mark(aid, ok=False, note=msg, checked_at=now)
            return {**base, "ok": False, "message": msg}
        except Exception as e:
            msg = f"保活未确认：{self._safe_error(e, acc)}"
            self._mark(aid, note=msg, checked_at=now)  # 不改 ok 原状态
            return {**base, "ok": False, "transient": True,
                    "message": msg}
        fields: dict[str, Any] = {
            "ok": True, "note": "保活成功", "checked_at": now,
            "last_keepalive": now,
            "expires_at": account_expiry(
                acc.get("cookies_exp"),
                acc.get("expiry_anchor") or acc.get("created_at"))}
        self._mark(aid, **fields)
        return {**base, "ok": True, "message": "保活成功",
                "lease": lease_info}

    # ---- 清理旁聊接口预留 ----
    def cleanup_candidates(self) -> list[dict]:
        """启用账号清单，供 cleanup.py 替代自读 accounts.json。"""
        return [{"id": a["id"], "label": a.get("label") or a["id"]}
                for a in self.list_accounts()
                if a.get("enabled", True) and a.get("id")]

    async def cleanup_side_chats(self, aid: Optional[str] = None, *,
                                 dry_run: bool = True) -> dict:
        """旁聊清理预留接口：执行器未接入时明确返回 skipped，不假装删除。

        接入方式：给 self.cleanup_runner 赋值
        callable(account_id, label, dry_run) -> dict（可为 async），
        或由 main 把现有 cleanup.run_cleanup 接到这里。
        协议侧 session 列表/删除路径尚未在 shell 验证，故不在此实现。
        """
        targets = ([c for c in self.cleanup_candidates()
                    if c["id"] == aid] if aid
                   else self.cleanup_candidates())
        if aid and not targets:
            raise AccountNotFound("账号不存在或未启用")
        if self.cleanup_runner is None:
            return {"ok": False, "skipped": True, "dry_run": dry_run,
                    "reason": "旁聊清理执行器未接入 accounts.cleanup_runner",
                    "targets": targets}
        results = []
        for t in targets:
            r = self.cleanup_runner(t["id"], t["label"], dry_run)
            if asyncio.iscoroutine(r):
                r = await r
            results.append({"account_id": t["id"], "label": t["label"],
                            "result": r})
        return {"ok": True, "skipped": False, "dry_run": dry_run,
                "results": results}

    # ---- async 包装（供 FastAPI main 直接 await） ----
    async def atest_account(self, aid: str, **kw) -> dict:
        return await asyncio.to_thread(self.test_account, aid, **kw)

    async def arefresh_quota(self, aid: str) -> dict:
        return await asyncio.to_thread(self.refresh_quota, aid)

    async def akeepalive(self, aid: Optional[str] = None, **kw) -> dict:
        return await asyncio.to_thread(self.keepalive, aid, **kw)


_default_pool: Optional[AccountPool] = None


def get_default_pool() -> AccountPool:
    """进程内单例（懒构造，不读文件）；main 对接用这个。"""
    global _default_pool
    if _default_pool is None:
        _default_pool = AccountPool()
    return _default_pool


__all__ = [
    "AccountPool", "get_default_pool", "AccountError", "AccountNotFound",
    "AccountStoreError", "AccountAuthError", "QuotaUnavailable",
    "normalize_proxy", "proxy_url_of", "mask_proxy", "public_proxy",
    "public_account", "redact_account", "parse_cookie_header",
    "clean_cookies", "cookie_header_of", "account_expiry",
    "parse_subscription_response", "extract_subscription_action_id",
    "QUOTA_SOURCE",
]
