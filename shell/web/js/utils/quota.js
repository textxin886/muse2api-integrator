// 额度工具：周额度只有百分比，额外额度 extra_left 是 "1B tokens left" 这类文本。
// 总额度 = 周额度剩余% + 额外额度（解析求和），不虚构周额度绝对值。
const MULT = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 };

export function parseExtra(v) {
  if (v == null) return null;
  if (typeof v === "number") return v;
  if (/^\s*-/.test(String(v))) return null;
  const m = String(v).replace(/,/g, "").match(/([\d.]+)\s*([KMBT])?/i);
  if (!m) return null;
  return parseFloat(m[1]) * (MULT[(m[2] || "").toUpperCase()] || 1);
}

export function fmtTokens(n) {
  if (n == null || isNaN(n) || n < 0) return "—";
  for (const [s, m] of [["T", 1e12], ["B", 1e9], ["M", 1e6], ["K", 1e3]]) {
    if (n >= m) {
      const v = n / m;
      return (v >= 100 ? Math.round(v) : v.toFixed(v % 1 ? 2 : 0)) + s;
    }
  }
  return String(Math.round(n));
}

// 单账号总额度文案：周剩余 55% + 额外 1B
export function totalQuotaText(a) {
  const q = a?.quota || {};
  const parts = [];
  if (typeof q.weekly_used_pct === "number")
    parts.push(`周剩余 ${Math.min(100, Math.max(0, 100 - q.weekly_used_pct))}%`);
  const extra = parseExtra(q.extra_left);
  if (extra != null) parts.push(`额外 ${fmtTokens(extra)}`);
  else if (q.extra_left) parts.push(`额外 ${q.extra_left}`);
  return parts.length ? parts.join(" + ") : "未读到额度";
}

// 全池额外额度合计（tokens）
export function totalExtra(accounts) {
  const vals = (accounts || []).map(a => parseExtra(a?.quota?.extra_left))
    .filter(v => v != null);
  return vals.length ? vals.reduce((s, v) => s + v, 0) : null;
}
