// API 渠道「测试连接」可用状态：未填齐时禁用并给出明确提示，填齐才可点真测。
// 纯逻辑，前端与单测共用。
export function channelTestState(form) {
  if (!form) return { ready: false, hint: "先填写渠道信息" };
  const baseUrl = String(form.baseUrl || "").trim();
  if (!baseUrl) return { ready: false, hint: "填 Base URL 和 API Key 后可测试连接" };
  let url;
  try { url = new URL(baseUrl); } catch { url = null; }
  if (!url || !["http:", "https:"].includes(url.protocol)) {
    return { ready: false, hint: "Base URL 需以 http:// 或 https:// 开头" };
  }
  const hasKey = (form.keys || []).some((k) =>
    k && k.enabled !== false && (String(k.apiKey || "").trim() || k.has_key));
  if (!hasKey) return { ready: false, hint: "填 API Key 后可测试连接" };
  return { ready: true, hint: "" };
}
