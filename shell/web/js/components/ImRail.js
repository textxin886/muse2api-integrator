// 即时通讯式窄导航栏 + 头像/时间小工具，私聊与群聊共用。
// 导航项：消息 / 群聊 / 通讯录 / 代理池 / 同步 / 设置，点选由父页面决定去向。

const ICONS = {
  chat: "M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-5 4z",
  group: "M8 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zm8.5-.5a3 3 0 1 0-2-5.2M2.5 20c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5M15.5 15.3c2.4.3 4.2 2 4.7 4.7",
  contacts: "M5 3h13a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zm4.5 8.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM6 17c.5-2 1.8-3 3.5-3s3 1 3.5 3",
  globe: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zm-9-9h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3z",
  sync: "M20 12a8 8 0 0 1-13.7 5.6L4 15m0 0v4h4M4 12a8 8 0 0 1 13.7-5.6L20 9m0 0V5h-4",
  gear: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm7.4-3a7.4 7.4 0 0 0-.1-1.2l2-1.6-2-3.4-2.4 1a7.6 7.6 0 0 0-2-1.2L14.5 3h-5l-.4 2.6a7.6 7.6 0 0 0-2 1.2l-2.4-1-2 3.4 2 1.6a7.4 7.4 0 0 0 0 2.4l-2 1.6 2 3.4 2.4-1a7.6 7.6 0 0 0 2 1.2l.4 2.6h5l.4-2.6a7.6 7.6 0 0 0 2-1.2l2.4 1 2-3.4-2-1.6c.06-.4.1-.8.1-1.2z",
};

export const RAIL_ITEMS = [
  ["chat", "消息", "chat"],
  ["groups", "群聊", "group"],
  ["contacts", "通讯录", "contacts"],
  ["proxy", "代理池", "globe"],
  ["sync", "同步", "sync"],
  ["settings", "设置", "gear"],
];

export default {
  name: "ImRail",
  props: { active: { type: String, default: "chat" } },
  emits: ["select"],
  data: () => ({ items: RAIL_ITEMS, icons: ICONS }),
  template: `
  <nav class="im-rail">
    <div class="im-rail-logo"><img src="assets/icons/logo.png" alt=""></div>
    <button v-for="[key,label,icon] in items" :key="key" type="button"
      class="im-rail-item" :class="{active: active===key}"
      :title="label" :aria-pressed="active===key"
      @click="$emit('select', key)">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
        <path :d="icons[icon]" /></svg>
      <span>{{ label }}</span>
    </button>
  </nav>`,
};

// 头像字母：取标签第一个字母/汉字，大写展示
export function avatarLetter(label) {
  const s = String(label || "?").trim();
  const m = s.match(/[A-Za-z0-9\u4e00-\u9fff]/);
  return (m ? m[0] : s[0] || "?").toUpperCase();
}

// 头像底色：按标签哈希取色相，同一账号颜色稳定
export function avatarStyle(label) {
  let h = 0;
  for (const ch of String(label || "")) h = (h * 31 + ch.codePointAt(0)) % 360;
  return { background: `hsl(${h} 62% 52%)` };
}

// 气泡时间：今天只显时分，往日带月日（东八区）
export function fmtBubbleTime(v) {
  if (!v) return "";
  const d = new Date(typeof v === "number" && v < 1e12 ? v * 1000 : v);
  if (isNaN(d)) return "";
  const fmt = (x) => new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "numeric",
    day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(x);
  const get = (parts, t) => parts.find(p => p.type === t)?.value || "";
  const p = fmt(d), now = fmt(new Date());
  const sameDay = ["year", "month", "day"]
    .every(t => get(p, t) === get(now, t));
  const day = `${get(p, "month")}/${get(p, "day")}`;
  return (sameDay ? "" : day + " ") + `${get(p, "hour")}:${get(p, "minute")}`;
}

// 跨页面跳控制台某个页签：先记下页签，再切 hash，控制台挂载时读取
export function goConsoleTab(tab) {
  try { sessionStorage.setItem("im-console-tab", tab); } catch { /* 忽略 */ }
  dispatchEvent(new CustomEvent("im-console-tab", { detail: tab }));
  const k = location.hash.replace(/^#\/?/, "").split(/[/?]/)[0];
  if (k !== "chat" && k !== "console") location.hash = "chat";
}
