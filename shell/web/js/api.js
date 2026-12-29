// 统一接口层：页面只调自家 /api/*，密钥在服务端，前端不带钥。
import { fmtDateTime } from "./utils/time.js";
export { fmtDateTime, fmtDate, fmtClock } from "./utils/time.js";
// 接口报错统一成可读文案：FastAPI 的 detail 可能是字符串 / 数组(422) / 对象，
// 网关错误可能是整页 HTML，都不能原样甩给用户（更不能变成 [object Object]）。
function errText(data, status) {
  let d = data?.detail ?? data?.message ?? data?.error;
  if (Array.isArray(d))
    d = d.map(x => x?.msg || x?.message || JSON.stringify(x)).join("；");
  else if (d && typeof d === "object") d = d.msg || d.message || "";
  if (!d && data?.raw)
    d = String(data.raw).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ")
      .trim().slice(0, 200);
  if (!d) d = `请求失败（HTTP ${status}）`;
  if (status === 401) d += "（登录可能已过期，请刷新页面重新登录）";
  return d;
}
async function req(path, opt = {}) {
  const { headers, ...rest } = opt;
  let r;
  try {
    r = await fetch(path, {
      headers: { "Content-Type": "application/json", ...headers },
      credentials: "same-origin",
      ...rest,
    });
  } catch {
    throw new Error("网络连接失败，请确认服务在运行后重试");
  }
  const text = await r.text();
  let data = {};
  if (text) {
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
  }
  if (!r.ok) {
    const e = new Error(errText(data, r.status));
    e.status = r.status;
    throw e;
  }
  return data;
}
const seg = (id) => encodeURIComponent(String(id));
const post = (path, body = {}) =>
  req(path, { method: "POST", body: JSON.stringify(body) });

export const api = {
  authStatus: () => req("/api/auth/status"),
  authSetup: (password, remember) => post("/api/auth/setup", { password, remember }),
  authLogin: (password, remember) => post("/api/auth/login", { password, remember }),
  authLogout: () => post("/api/auth/logout"),
  authChange: (oldPw, newPw) => post("/api/auth/change", { old: oldPw, new: newPw }),
  health: () => req("/api/health"),
  homeSummary: () => req("/api/home-summary"),
  accounts: () => req("/api/accounts"),
  testAccount: (id) => post(`/api/accounts/${seg(id)}/test`),
  accountJobs: () => req("/api/accounts/jobs"),
  refreshQuota: (id) => post(`/api/accounts/${seg(id)}/quota`),
  chatGroup: (members, message, history) =>
    post("/api/chat", { members, message, history }),
  chatSingle: (member, message, history) =>
    post("/api/chat/single", { member, message, history }),
  ledger: () => req("/api/ledger"),
  saveLedger: (notes) =>
    req("/api/ledger", { method: "PUT", body: JSON.stringify({ notes }) }),
  cleanupStatus: () => req("/api/cleanup/status"),
  cleanupList: () => req("/api/cleanup/list"),
  cleanupRun: () => post("/api/cleanup/run", { force: true }),
  addAccount: (body) => post("/api/accounts", body),
  exportAccounts: (password) => post("/api/accounts/export", { password }),
  importAccounts: (password, data) => post("/api/accounts/import", { password, data }),
  patchAccount: (id, body) => req(`/api/accounts/${seg(id)}`,
    { method: "PATCH", body: JSON.stringify(body) }),
  deleteAccount: (id) => req(`/api/accounts/${seg(id)}`, { method: "DELETE" }),
  clearCooldown: (id) => post(`/api/accounts/${seg(id)}/clear-cooldown`),
  keepalive: () => post("/api/accounts/keepalive"),
  proxyGet: () => req("/api/proxy"),
  proxyPut: (global) => req("/api/proxy",{method:"PUT",body:JSON.stringify({global})}),
  status: () => req("/api/status"),
  tasks: () => req("/api/tasks?limit=100"),
  deleteTask: (id) => req(`/api/tasks/${seg(id)}`, { method: "DELETE" }),
  clearTasks: (keep = 0) => post("/api/tasks/clear", { keep }),
  media: () => req("/api/media"),
  deleteMedia: (names) => post("/api/media/delete", { names }),
  settings: () => req("/api/settings"),
  updateCheck: (force=false) => req("/api/update/check"+(force?"?force=true":"")),
  updateApply: () => post("/api/update/apply"),
  updateRestart: () => post("/api/update/restart"),
  revealKey: (password) => post("/api/settings/reveal-key", { password }),
  resetKey: (confirm) => post("/api/settings/reset-key", { confirm }),
  saveSettings: (settings, queue) => req("/api/settings",
    { method: "PUT", body: JSON.stringify({ settings, queue }) }),
  // 多账号控制台（协议直连唯一通道）
  consoleChannels: () => req("/api/console/channels"),
  consoleAccounts: (sort = "quota") => req(`/api/console/accounts?sort=${encodeURIComponent(sort)}`),
  consoleSwitch: (body) => post("/api/console/switch", body),
  consoleQuota: () => req("/api/console/quota"),
  consoleQuotaRefresh: () => post("/api/console/quota/refresh"),
  consoleChat: (account_id, message, history, attachments = []) =>
    post("/api/console/chat", { account_id, message, history, attachments }),
  consoleChatHistory: (id) => req(`/api/console/chat/${seg(id)}`),
  consoleChatClear: (id) => post(`/api/console/chat/${seg(id)}/clear`),
  consoleGroups: () => req("/api/console/groups"),
  consoleGroupCreate: (name, members) =>
    post("/api/console/groups", { name, members }),
  consoleGroupUpdate: (id, body) => req(`/api/console/groups/${seg(id)}`,
    { method: "PUT", body: JSON.stringify(body) }),
  consoleGroupDelete: (id) => req(`/api/console/groups/${seg(id)}`, { method: "DELETE" }),
  consoleGroupTask: (id, message, mode, extra = {}) =>
    post(`/api/console/groups/${seg(id)}/task`, { message, mode, ...extra }),
  consoleGroupClear: (id) => post(`/api/console/groups/${seg(id)}/clear`),
  consoleTasks: () => req("/api/console/tasks"),
  consoleTask: (id) => req(`/api/console/tasks/${seg(id)}`),
};

export async function downloadLogin() {
  // 已登录工作台即可下载，不再单独输密钥
  let r;
  try {
    r = await fetch("/api/downloads/account-login",
      { credentials: "same-origin" });
  } catch { throw new Error("网络连接失败，下载未开始"); }
  if (!r.ok)
    throw new Error(`下载失败（HTTP ${r.status}），请确认已登录且文件存在`);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(await r.blob());
  a.download = "Muse账号登录器.zip";
  document.body.appendChild(a); a.click(); a.remove();
  // 立刻 revoke 会让部分浏览器取消下载，延后释放
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

export const fmtTime = fmtDateTime; // 全站统一东八区，见 utils/time.js
export const fmtLeft = (ts) => {
  if (!ts) return "—";
  const n = Number(ts);
  if (!isFinite(n)) return "—";
  // 兼容秒 / 毫秒时间戳（毫秒误当秒会显示成几万天）
  const s = (n > 1e12 ? n / 1000 : n) - Math.floor(Date.now() / 1000);
  if (s <= 0) return "已过期";
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600);
  return d > 0 ? `${d}天${h}时` : `${h}时${Math.floor((s % 3600) / 60)}分`;
};
