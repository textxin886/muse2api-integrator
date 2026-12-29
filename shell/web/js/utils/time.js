// 全站统一时间格式化：东八区（Asia/Shanghai）
// 入参兼容：秒级时间戳 / 毫秒时间戳 / ISO 字符串（如 2026-12-29T07:11:45Z）/ Date
export const TZ = "Asia/Shanghai";

export function toDate(v) {
  if (v == null || v === "") return null;
  if (v instanceof Date) return isNaN(v) ? null : v;
  if (typeof v === "number") return new Date(v < 1e12 ? v * 1000 : v);
  if (typeof v === "string" && /^\d+(\.\d+)?$/.test(v.trim())) {
    const n = Number(v);
    return new Date(n < 1e12 ? n * 1000 : n);
  }
  const d = new Date(v);
  return isNaN(d) ? null : d;
}

const pad = (p, t) => p.find(x => x.type === t)?.value || "";

export function fmtDateTime(v) {
  const d = toDate(v);
  if (!d) return "—";
  const p = new Intl.DateTimeFormat("zh-CN", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(d);
  return `${pad(p,"year")}-${pad(p,"month")}-${pad(p,"day")} ${pad(p,"hour")}:${pad(p,"minute")}:${pad(p,"second")}`;
}

export function fmtDate(v) {
  const d = toDate(v);
  if (!d) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: TZ, year: "numeric", month: "long", day: "numeric", weekday: "long",
  }).format(d);
}

export function fmtClock(v = new Date()) {
  const d = toDate(v);
  if (!d) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: TZ, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).format(d);
}

// 兼容旧名
export const fmtTime = fmtDateTime;
