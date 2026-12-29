// 统一接口层：页面只调自家 /api/*，密钥在服务端，前端不带钥。
import { fmtDateTime } from "./utils/time.js";
export { fmtDateTime, fmtDate, fmtClock } from "./utils/time.js";
async function req(path, opt = {}) {
  const r = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opt,
  });
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!r.ok) throw new Error(data.detail || data.raw || `HTTP ${r.status}`);
  return data;
}
const post = (path, body = {}) =>
  req(path, { method: "POST", body: JSON.stringify(body) });

export const api = {
  health: () => req("/api/health"),
  accounts: () => req("/api/accounts"),
  testAccount: (id) => post(`/api/accounts/${id}/test`),
  refreshQuota: (id) => post(`/api/accounts/${id}/quota`),
  chatGroup: (members, message, history) =>
    post("/api/chat", { members, message, history }),
  chatSingle: (member, message, history) =>
    post("/api/chat/single", { member, message, history }),
  skills: () => req("/api/skills"),
  ledger: () => req("/api/ledger"),
  saveLedger: (notes) =>
    req("/api/ledger", { method: "PUT", body: JSON.stringify({ notes }) }),
  cleanupStatus: () => req("/api/cleanup/status"),
  cleanupList: () => req("/api/cleanup/list"),
  cleanupRun: () => post("/api/cleanup/run", { force: true }),
  addAccount: (body) => post("/api/accounts", body),
  patchAccount: (id, body) => req(`/api/accounts/${id}`,
    { method: "PATCH", body: JSON.stringify(body) }),
  deleteAccount: (id) => req(`/api/accounts/${id}`, { method: "DELETE" }),
  clearCooldown: (id) => post(`/api/accounts/${id}/clear-cooldown`),
  keepalive: () => post("/api/accounts/keepalive"),
  proxyGet: () => req("/api/proxy"),
  proxyPut: (global) => req("/api/proxy",{method:"PUT",body:JSON.stringify({global})}),
  proxyApply: (ids) => post("/api/proxy/apply", ids?{ids}:{}),
  proxyClearAccounts: (ids) => post("/api/proxy/clear-accounts", ids?{ids}:{}),
  status: () => req("/api/status"),
  tasks: () => req("/api/tasks?limit=100"),
  deleteTask: (id) => req(`/api/tasks/${id}`, { method: "DELETE" }),
  clearTasks: (keep = 0) => post("/api/tasks/clear", { keep }),
  media: () => req("/api/media"),
  deleteMedia: (names) => post("/api/media/delete", { names }),
  settings: () => req("/api/settings"),
  kernels: () => req("/api/kernels"),
  updateCheck: (force=false) => req("/api/update/check"+(force?"?force=true":"")),
  kernelCheck: (id) => post(`/api/kernels/${id}/check`),
  kernelDownload: (id) => post(`/api/kernels/${id}/download`),
  kernelUpdate: (id) => post(`/api/kernels/${id}/update`),
  kernelUpdateAll: () => post("/api/kernels/update-all"),
  revealKey: (key) => post("/api/settings/reveal-key", { key }),
  resetKey: (confirm) => post("/api/settings/reset-key", { confirm }),
  saveSettings: (settings, queue) => req("/api/settings",
    { method: "PUT", body: JSON.stringify({ settings, queue }) }),
};

export async function downloadLogin() {
  const { value } = await ElementPlus.ElMessageBox.prompt(
    "zip 内含代理配置，请输入管理密钥下载", "下载账号登录器",
    { inputType: "password", confirmButtonText: "下载" });
  const r = await fetch("/api/downloads/account-login",
    { headers: { Authorization: `Bearer ${value}` } });
  if (!r.ok) throw new Error("密钥不对或文件不存在");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(await r.blob());
  a.download = "Muse账号登录器.zip"; a.click();
  URL.revokeObjectURL(a.href);
}

export const fmtTime = fmtDateTime; // 全站统一东八区，见 utils/time.js
export const fmtLeft = (ts) => {
  if (!ts) return "—";
  const s = ts - Math.floor(Date.now() / 1000);
  if (s <= 0) return "已过期";
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600);
  return d > 0 ? `${d}天${h}时` : `${h}时${Math.floor((s % 3600) / 60)}分`;
};
