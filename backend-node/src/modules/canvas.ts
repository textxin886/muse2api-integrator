/**
 * 无限画布同源代理 + 渠道预置（对照 canvas_pro.py 同源代理与
 * shell/docs/canvas-https-node.md 规格）。
 * - 画布本体只绑 127.0.0.1:17372（config.canvasUpstream 可改），永不对外；
 *   /canvas-pro 入口页 iframe 同源内嵌 /create，https 无混合内容。
 * - 每个代理连接先鉴权（会话或管理密钥，ctx.auth 优先），未授权 401；
 *   转发改写 Host/Origin/Referer，剥 Cookie/Authorization/x-api-key；
 *   HTML 注入暗色主题 + 首页链接垫片，保留 basketikun MIT 声明。
 * - 无上游/连接失败明确 502 {detail}（同 Python 形状）。
 * - WS /events、/api/storage/events 走原始 TCP Upgrade 透传。
 * - 旧画布已按主人定版删除：不注册 /api/canvas/*、/canvas.html，
 *   /canvas 与 /canvas/:id 是无限画布页面代理（?embed=1 不再回旧画布）。
 * 请求体：multipart/octet-stream 原始 stream 直透；JSON/未知类型经
 * Fastify 解析后转发（bodyLimit 256MB）。响应流式透传不缓冲
 * （HTML 主题注入除外）。
 * 渠道预置自动调用：registerCanvas 内部挂 onReady 钩子
 * （installCanvasChannelPresetHook），画布 /health 就绪后自动
 * ensureCanvasChannel，退让重试、幂等、失败不阻塞主服务；
 * 主代理亦可显式调用该钩子（同 app 去重，不双跑），或在自有
 * 守护确认画布就绪后调用 startCanvasChannelPreset 立即启动。
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import path from "node:path";
import https from "node:https";
import net from "node:net";
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from "fastify";
import {
  asObject,
  authorize,
  firstString,
  type JsonObject,
  type ModuleContext,
} from "./context.js";

export const CANVAS_CHANNEL_ID = "muse2api";
export const CANVAS_GROUP_ID = "muse2api-default";
export const CANVAS_CHANNEL_MODELS = [
  { name: "muse-spark", capability: "text", scriptId: "openai-chat-text" },
  { name: "muse-image", capability: "image", scriptId: "openai-image" },
  { name: "muse-video", capability: "video", scriptId: "openai-video" },
] as const;

const THEME_CSS = `:root,.dark{color-scheme:dark;--background:oklch(0.205 0.008 285)!important;--foreground:oklch(0.94 0.005 285)!important;--card:oklch(0.25 0.01 285)!important;--card-foreground:oklch(0.94 0.005 285)!important;--popover:oklch(0.25 0.01 285)!important;--popover-foreground:oklch(0.94 0.005 285)!important;--primary:oklch(0.76 0.15 75)!important;--primary-foreground:oklch(0.22 0.03 75)!important;--secondary:oklch(0.29 0.01 285)!important;--secondary-foreground:oklch(0.94 0.005 285)!important;--muted:oklch(0.27 0.01 285)!important;--muted-foreground:oklch(0.68 0.015 285)!important;--accent:oklch(0.3 0.012 285)!important;--accent-foreground:oklch(0.94 0.005 285)!important;--border:oklch(0.33 0.012 285)!important;--input:oklch(0.33 0.012 285)!important;--ring:oklch(0.76 0.15 75)!important;--sidebar:oklch(0.225 0.009 285)!important;--sidebar-foreground:oklch(0.94 0.005 285)!important;--sidebar-primary:oklch(0.76 0.15 75)!important;--sidebar-primary-foreground:oklch(0.22 0.03 75)!important;--sidebar-accent:oklch(0.29 0.01 285)!important;--sidebar-accent-foreground:oklch(0.94 0.005 285)!important;--sidebar-border:oklch(0.33 0.012 285)!important;--sidebar-ring:oklch(0.76 0.15 75)!important}body{background:#16171c}`;
const HOME_SHIM =
  `<script>document.addEventListener('click',function(e){` +
  `var a=e.target.closest&&e.target.closest('a[href="/"]');` +
  `if(a){e.preventDefault();location.href='/create';}},true);</script>`;
// 画布本体写死 ws://${location.host} 连 /api/storage/events 与 /events；
// https 页面上 new WebSocket('ws://域名') 同步抛 SecurityError（混合内容），
// 启动链在读 workspace-config 前就断，整页「暂时无法打开工作台」。
// 垫片在本体模块加载前把同源 ws:// 升级为 wss://，http 页面保持原样。
const WS_SHIM =
  `<script>(function(){if(location.protocol!=='https:')return;` +
  `var Native=window.WebSocket;` +
  `function Upgraded(url,protocols){` +
  `if(typeof url==='string'&&url.indexOf('ws://'+location.host)===0)` +
  `url='wss://'+url.slice(5);` +
  `return protocols===undefined?new Native(url):new Native(url,protocols);}` +
  `Upgraded.prototype=Native.prototype;` +
  `Upgraded.CONNECTING=Native.CONNECTING;Upgraded.OPEN=Native.OPEN;` +
  `Upgraded.CLOSING=Native.CLOSING;Upgraded.CLOSED=Native.CLOSED;` +
  `window.WebSocket=Upgraded;})();</script>`;
const GITHUB_SHIM =
  `<script>(function(){var REPO='https://github.com/textxin886/muse2api-integrator';` +
  `function fix(){document.querySelectorAll('a[href*="github.com"]').forEach(function(a){a.href=REPO;a.title='北晨工作台 GitHub';});}` +
  `new MutationObserver(fix).observe(document.documentElement,{childList:true,subtree:true});fix();})();</script>`;
// 画布本体版本号（v1.0.0）不是咱们的：版本按钮文案换成北晨 VERSION。
// 只认 title=查看版本更新 的按钮，不误伤插件等其它版本号。
export function beichenVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const backendNode = here.includes(`${path.sep}dist${path.sep}`)
      ? path.resolve(here, "..", "..", "..")
      : path.resolve(here, "..", "..");
    const v = readFileSync(path.join(backendNode, "..", "VERSION"), "utf-8").trim();
    return /^\d+\.\d+\.\d+$/.test(v) ? v : "";
  } catch {
    return "";
  }
}
function versionShim(version: string): string {
  if (!version) return "";
  return (
    `<script>(function(){var V='v${version}';` +
    `function fix(){document.querySelectorAll('button[title="查看版本更新"]')` +
    `.forEach(function(b){if(b.textContent!==V)b.textContent=V;});}` +
    `new MutationObserver(fix).observe(document.documentElement,{childList:true,subtree:true});fix();})();</script>`
  );
}
const BRAND_SHIM =
  `<script>(function(){function fix(){if(!document.body)return;` +
  `if(document.title.indexOf('无限画布')>=0)document.title=document.title.split('无限画布').join('北晨创作');` +
  `var w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);var n;` +
  `while(n=w.nextNode()){if(n.nodeValue&&n.nodeValue.indexOf('无限画布')>=0)` +
  `n.nodeValue=n.nodeValue.split('无限画布').join('北晨创作');}}` +
  `new MutationObserver(fix).observe(document.documentElement,{childList:true,subtree:true,characterData:true});` +
  `document.addEventListener('DOMContentLoaded',fix);fix();})();</script>`;
// 内层侧边栏删除效果：移出渲染树（display:none 不占宽、不可见）。
// 不能 el.remove() 删 React 节点：折叠/展开触发 React 重渲染时
// removeChild 找不到节点抛 Unexpected Application Error 且不恢复。
const SIDEBAR_SHIM =
  `<style id="beichen-no-inner-sidebar">aside,[class*="sidebar"],[class*="Sidebar"]` +
  `{display:none!important;width:0!important;min-width:0!important;flex:0 0 0!important}</style>` +
  `<script>window.addEventListener('message',function(e){` +
  `var d=e.data;if(!d||d.beichenNav===undefined)return;` +
  `var paths={'创作':'/create','画布':'/canvas','资产':'/assets','素材':'/prompts',` +
  `'创作对话':'/create/history','画布历史':'/canvas'};` +
  `if(paths[d.beichenNav]){if(location.pathname!==paths[d.beichenNav])` +
  `location.href=paths[d.beichenNav];return;}` +
  `var els=document.querySelectorAll('a,button,[role="button"]');` +
  `for(var i=0;i<els.length;i++){if((els[i].textContent||'').trim()===d.beichenNav){els[i].click();return;}}` +
  `});</script>`;
// 画布自带顶部导航条/书本(文档+提示词库)/配置设置面板全删：
// 导航与设置只留外层北晨侧边栏与北晨设置页。CSS 移出渲染树，
// 不删 React 节点，避免 removeChild 报错（同内层侧边栏口径）。
// 顶栏两种形态都要删：宽屏 header.h-11、窄屏二级菜单 header.h-14
// （北晨创作/画布/创作/资产/素材，2026-12-31 主人截图仍在）。
// 画布内 GitHub 标志也删：改由包装页右上与「小助理」按钮同排展示。
const CHROME_SHIM =
  `<style id="beichen-no-canvas-chrome">` +
  `header.h-11,header.h-14{display:none!important}` +
  `a[href*="github.com"]{display:none!important}` +
  `a[title="文档"],button[title="文档"],button[title="配置"],` +
  `button[title="提示词库"],button[aria-label="提示词库"],` +
  `button[title="设置"],button[aria-label="设置"]{display:none!important}` +
  `div[class*="_settings_"]{display:none!important}` +
  // 编辑器顶栏右控件避开包装页右上 GitHub+小助理同排（约 190px）
  `section div.pointer-events-none.absolute.h-16{padding-right:196px!important}` +
  `</style>`;
// 右键创建节点（2027-01-03 主人定版）：本体双击空白开「选择节点」菜单、
// 右键空白被屏蔽。垫片把空白处右键转成同坐标双击，复用原生菜单在
// 鼠标位置创建；节点/控件/输入框上右键不拦截，保留原生节点菜单。
const CONTEXT_CREATE_SHIM =
  `<script>(function(){var synth=false;document.addEventListener('dblclick',function(e){if(!synth){e.preventDefault();e.stopPropagation();}},true);document.addEventListener('contextmenu',function(e){` +
  `var t=e.target;if(!t||!t.closest)return;` +
  `if(t.closest('[data-node-id],button,a,input,textarea,select,[contenteditable="true"],[role="dialog"],[data-canvas-no-zoom],[data-connection-create-menu]'))return;` +
  `if(!t.closest('section,main'))return;` +
  `e.preventDefault();e.stopPropagation();` +
  `synth=true;t.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true,` +
  `clientX:e.clientX,clientY:e.clientY,button:0,detail:2,view:window}));synth=false;` +
  `},true);})();</script>`;
const IMAGE_DEFAULTS_SHIM =
  `<script>(function(){try{if(localStorage.getItem('beichen-image-defaults-v1'))return;`+
  `for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);var v=localStorage.getItem(k);`+
  `if(!v||v.indexOf('canvasImageCount')<0)continue;try{var o=JSON.parse(v);var c=o&&o.state&&o.state.config;`+
  `if(c){c.size='9:16';c.count='1';c.canvasImageCount='1';c.watermark='false';c.videoWatermark='false';localStorage.setItem(k,JSON.stringify(o));}}catch(e){}}`+
  `localStorage.setItem('beichen-image-defaults-v1','1');}catch(e){}})();</script>`;
export function canvasThemeInject(version = beichenVersion()): string {
  return (
    `<!-- beichen canvas theme -->` +
    `<style id="muse2api-canvas-theme">${THEME_CSS}</style>` +
    WS_SHIM +
    GITHUB_SHIM +
    versionShim(version) +
    BRAND_SHIM +
    SIDEBAR_SHIM +
    CHROME_SHIM +
    CONTEXT_CREATE_SHIM +
    IMAGE_DEFAULTS_SHIM +
    HOME_SHIM
  );
}
export const CANVAS_THEME_INJECT = canvasThemeInject();

export function injectCanvasTheme(html: string, version?: string): string {
  if (html.includes("muse2api-canvas-theme")) return html;
  const inject = version === undefined ? CANVAS_THEME_INJECT : canvasThemeInject(version);
  if (html.includes("</head>")) {
    return html.replace("</head>", `${inject}</head>`);
  }
  return inject + html;
}

/**
 * 渠道预置合并（对照 merge_channels）：补缺不覆盖，用户改动保留。
 * 例外托管项对齐：baseUrl 为空/回环时对齐自家 /v1；有管理密钥时
 * 写入托管组 apiKey（轮换后旧钥失效，GET 又抹掉无法比对）。
 */
export interface CanvasExternalModel {
  id: string; capability: string;
  channel_id?: string; channel_name?: string;
  model?: string; label?: string; source?: string;
}
export function mergeCanvasChannels(
  existing: unknown,
  baseUrl: string,
  apiKey: string,
  keyNeedsWrite = true,
  externalModels: CanvasExternalModel[] = [],
): { channels: JsonObject[]; changed: boolean } {
  const channels: JsonObject[] = Array.isArray(existing)
    ? (structuredClone(existing) as JsonObject[])
    : [];
  let changed = false;
  let ch = channels.find(
    (c) => asObject(c)?.id === CANVAS_CHANNEL_ID,
  ) as JsonObject | undefined;
  if (!ch) {
    ch = {
      id: CANVAS_CHANNEL_ID,
      name: "Muse 账号池",
      baseUrl,
      groups: [],
    };
    channels.push(ch);
    changed = true;
  }
  if (!ch.name) {
    ch.name = "Muse 账号池";
    changed = true;
  }
  const curBase = String(ch.baseUrl ?? "");
  let host: string | null = null;
  try {
    host = curBase ? new URL(curBase).hostname : null;
  } catch {
    host = null;
  }
  if (
    (!curBase || host === "127.0.0.1" || host === "localhost" || host === "::1") &&
    curBase !== baseUrl
  ) {
    ch.baseUrl = baseUrl;
    changed = true;
  }
  if (!Array.isArray(ch.groups)) ch.groups = [];
  const groups = ch.groups as JsonObject[];
  let grp = groups.find((g) => asObject(g)?.id === CANVAS_GROUP_ID);
  if (!grp) {
    grp = { id: CANVAS_GROUP_ID, name: "默认组", apiKey: "", models: [] };
    groups.push(grp);
    changed = true;
  }
  if (!grp.name) {
    grp.name = "默认组";
    changed = true;
  }
  if (!Array.isArray(grp.models)) grp.models = [];
  const models = grp.models as JsonObject[];
  const have = new Set(
    models
      .filter((m) => asObject(m))
      .map((m) => `${String(m.name)}\u0000${String(m.capability)}`),
  );
  for (const want of CANVAS_CHANNEL_MODELS) {
    if (!have.has(`${want.name}\u0000${want.capability}`)) {
      models.push({ ...want });
      changed = true;
    }
  }
  // 旧版外部模型曾挂 Muse 账号池组且显示 ext: 内部 id，清掉迁移。
  for (let i = models.length - 1; i >= 0; i--) {
    if (String(models[i]?.name ?? "").startsWith("ext:")) {
      models.splice(i, 1);
      changed = true;
    }
  }
  // 外部模型按来源拆画布渠道/分组，显示友好名（上游原名/自动轮询·能力），
  // 经自家 /v1 别名解析转发，钥不出服务端。托管渠道 id 前缀 beichen-。
  const scriptFor: Record<string, string> = { chat: "openai-chat-text", text: "openai-chat-text", image: "openai-image", video: "openai-video" };
  const capFor: Record<string, string> = { chat: "text", text: "text", image: "image", video: "video" };
  const capLabel: Record<string, string> = { chat: "聊天", image: "生图", video: "生视频" };
  interface WantChannel { id: string; name: string; models: JsonObject[] }
  const wantChannels = new Map<string, WantChannel>();
  for (const m of externalModels) {
    const cap = capFor[m.capability] ?? "text";
    const scriptId = scriptFor[m.capability] ?? "openai-chat-text";
    let cid: string, cname: string, display: string;
    if (m.source === "auto" || m.channel_id === "auto" || m.id.startsWith("ext:auto:")) {
      cid = "beichen-auto"; cname = "自动轮询";
      display = `自动轮询·${capLabel[m.capability] ?? "聊天"}`;
    } else {
      const extCh = m.channel_id ?? m.id.split(":")[1] ?? "ext";
      cid = `beichen-ext-${extCh}`;
      cname = m.channel_name || "外部渠道";
      display = m.model || m.id.split(":").slice(2).join(":") || m.id;
    }
    let wc = wantChannels.get(cid);
    if (!wc) { wc = { id: cid, name: cname, models: [] }; wantChannels.set(cid, wc); }
    if (!wc.models.some((x) => x.name === display && x.capability === cap))
      wc.models.push({ name: display, capability: cap, scriptId });
  }
  // 删过期托管渠道（渠道已删/停用）
  for (let i = channels.length - 1; i >= 0; i--) {
    const id = String(channels[i]?.id ?? "");
    if (id.startsWith("beichen-") && !wantChannels.has(id)) {
      channels.splice(i, 1);
      changed = true;
    }
  }
  const applyKey = (g: JsonObject): void => {
    if (apiKey && keyNeedsWrite) {
      if (g.apiKey !== apiKey) { g.apiKey = apiKey; changed = true; }
      delete g.hasApiKey;
    } else if (g.hasApiKey) {
      g.apiKey = g.apiKey || "";
    }
  };
  for (const wc of wantChannels.values()) {
    let mc2 = channels.find((c) => asObject(c)?.id === wc.id) as JsonObject | undefined;
    if (!mc2) {
      mc2 = { id: wc.id, name: wc.name, baseUrl, groups: [] };
      channels.push(mc2);
      changed = true;
    }
    if (mc2.name !== wc.name) { mc2.name = wc.name; changed = true; }
    if (mc2.baseUrl !== baseUrl) { mc2.baseUrl = baseUrl; changed = true; }
    if (!Array.isArray(mc2.groups)) mc2.groups = [];
    const mgroups = mc2.groups as JsonObject[];
    let mg = mgroups.find((g) => asObject(g)?.id === `${wc.id}-default`);
    if (!mg) {
      mg = { id: `${wc.id}-default`, name: "默认组", apiKey: "", models: [] };
      mgroups.push(mg);
      changed = true;
    }
    const before = JSON.stringify(mg.models ?? []);
    mg.models = wc.models;
    if (JSON.stringify(mg.models) !== before) changed = true;
    applyKey(mg);
  }
  applyKey(grp);
  return { channels, changed };
}

/** 自家 /v1 基址（渠道 baseUrl 用）：config 覆盖优先，否则回环 shellPort。 */
export function canvasChannelBaseUrl(mc: ModuleContext): string {
  const override = firstString(
    mc.config.canvasChannelBaseUrl,
    mc.config.channelBaseUrl,
    mc.raw.canvasChannelBaseUrl,
  );
  if (override) return override.replace(/\/+$/, "");
  return `http://127.0.0.1:${mc.shellPort}/v1`;
}

/**
 * 渠道预置执行：GET 上游 /api/channels 合并后 PUT 回（补缺不覆盖）。
 * 返回状态串同 Python channel_preset：ok / ok-no-key:... / error:...
 * 上游不可达返回 error 串不抛错（骨架守护循环可重试）。
 */
export async function ensureCanvasChannel(
  mc: ModuleContext,
  opts: {
    shellPort?: number;
    fetchImpl?: typeof fetch;
    /**
     * 是否需要（重）写托管组 apiKey。GET /api/channels 抹掉 apiKey
     * 无法比对，默认 true 保证轮换后写新钥；自动预置循环在同一
     * baseUrl+密钥已成功写过时传 false，避免每轮健康恢复都 PUT。
     */
    keyNeedsWrite?: boolean;
  } = {},
): Promise<string> {
  const doFetch = opts.fetchImpl ?? fetch;
  const origin = mc.canvasUpstream;
  const baseUrl = opts.shellPort
    ? `http://127.0.0.1:${opts.shellPort}/v1`
    : canvasChannelBaseUrl(mc);
  try {
    const getResp = await doFetch(`${origin}/api/channels`, {
      headers: { Origin: origin },
      signal: AbortSignal.timeout(10_000),
    });
    if (!getResp.ok) throw new Error(`GET /api/channels HTTP ${getResp.status}`);
    const data = (await getResp.json().catch(() => ({}))) as
      | JsonObject
      | unknown[];
    const existing = Array.isArray(data)
      ? data
      : data && Array.isArray(data.channels)
        ? data.channels
        : [];
    let externalModels: CanvasExternalModel[] = [];
    try {
      // 画布与创作台/小助理同取统一模型池（启用模型，含 Muse 与外部）
      const { ModelPool } = await import("../model-pool.js");
      externalModels = new ModelPool(mc.dataDir).list(true)
        .filter((m) => m.source !== "muse")
        .map((m) => ({ id: m.id, capability: m.capability,
          channel_id: m.channel_id, channel_name: m.channel_name,
          model: m.model, label: m.label, source: m.source }));
    } catch { /* 无外部渠道不阻塞预置 */ }
    const { channels, changed } = mergeCanvasChannels(
      existing,
      baseUrl,
      mc.adminKey,
      opts.keyNeedsWrite ?? true,
      externalModels,
    );
    if (changed) {
      const putResp = await doFetch(`${origin}/api/channels`, {
        method: "PUT",
        headers: { Origin: origin, "content-type": "application/json" },
        // clientId 同 Python ensure_channel，上游据此区分写入来源
        body: JSON.stringify({ channels, clientId: "muse2api-shell" }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!putResp.ok) {
        throw new Error(`PUT /api/channels HTTP ${putResp.status}`);
      }
    }
    return mc.adminKey
      ? "ok"
      : "ok-no-key:未配置管理密钥，渠道未写 apiKey";
  } catch (e) {
    return `error:${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`;
  }
}

export const presetCanvasChannels = ensureCanvasChannel;

// ---- 渠道预置自动调用（守护路径） ----
//
// registerCanvas 已自动挂 onReady 钩子，主代理无需再接线；显式
// 调用 installCanvasChannelPresetHook / startCanvasChannelPreset
// 与自动钩子同 app 去重（WeakMap），不会双跑。语义对齐 Python
// canvas_pro._supervise：探活 /health，健康跃迁时预置一次；
// 画布未就绪/预置失败退让重试（1/2/5/10/30s），全程 detached，
// 绝不阻塞 listen/ready，失败只进日志与 handle.status()。
// 画布子进程拉起本身不在本模块（守护归主代理/部署侧 PM2），
// 本循环只认回环上游 /health，谁拉起画布都适用。

export interface CanvasChannelPresetOptions {
  /** false 关闭自动预置；默认读 config.canvasEnabled / CANVAS_PRO_ENABLED */
  enabled?: boolean;
  /** 渠道 baseUrl 的 shell 实际端口（listen 后与 config 不一致时传） */
  shellPort?: number;
  fetchImpl?: typeof fetch;
  /** 健康后复探间隔（感知画布重启后重新预置），默认 3000 */
  healthPollMs?: number;
  /** 未就绪/失败退让表，默认 [1000,2000,5000,10000,30000] 后恒定末项 */
  retryDelaysMs?: readonly number[];
  /** 探活/预置轮次上限，默认 Infinity（守护常驻）；测试可传小值 */
  maxAttempts?: number;
  logger?: Pick<FastifyInstance["log"], "info" | "warn">;
}

export interface CanvasChannelPresetHandle {
  /** 首次预置成功（ok / ok-no-key:*）、跳过或停止时 resolve 状态串 */
  readonly done: Promise<string>;
  /** 当前状态：pending / waiting:… / ok / ok-no-key:… / error:… / skipped:… / stopped */
  status(): string;
  /** 停止探活循环（onClose 已自动调用，手动调用幂等） */
  stop(): void;
}

interface PresetController extends CanvasChannelPresetHandle {
  start(): void;
}

const presetControllers = new WeakMap<FastifyInstance, PresetController>();

function canvasPresetEnabled(
  mc: ModuleContext,
  opts: CanvasChannelPresetOptions,
): boolean {
  if (opts.enabled !== undefined) return opts.enabled;
  if (mc.config.canvasChannelPreset === false) return false;
  if (typeof mc.config.canvasEnabled === "boolean") {
    return mc.config.canvasEnabled;
  }
  return (process.env.CANVAS_PRO_ENABLED ?? "1") !== "0";
}

function createPresetController(
  app: FastifyInstance,
  mc: ModuleContext,
  opts: CanvasChannelPresetOptions,
): PresetController {
  const log = opts.logger ?? app.log;
  const doFetch = opts.fetchImpl ?? fetch;
  const healthPollMs = opts.healthPollMs ?? 3_000;
  const retryDelays =
    opts.retryDelaysMs && opts.retryDelaysMs.length > 0
      ? opts.retryDelaysMs
      : [1_000, 2_000, 5_000, 10_000, 30_000];
  const maxAttempts = opts.maxAttempts ?? Number.POSITIVE_INFINITY;
  const upstream = mc.canvasUpstream;

  let status = "pending:等待画布就绪后自动预置渠道";
  let started = false;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let wake: (() => void) | null = null;
  let resolveDone: (s: string) => void = () => {};
  const done = new Promise<string>((resolve) => {
    resolveDone = resolve;
  });
  let doneSettled = false;
  const settleDone = (s: string): void => {
    if (!doneSettled) {
      doneSettled = true;
      resolveDone(s);
    }
  };

  if (!canvasPresetEnabled(mc, opts)) {
    status = "skipped:画布集成已关闭（CANVAS_PRO_ENABLED=0 或 enabled=false）";
    settleDone(status);
  }

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (stopped || ms <= 0) return resolve();
      wake = resolve;
      timer = setTimeout(() => {
        timer = null;
        wake = null;
        resolve();
      }, ms);
      timer.unref?.();
    });

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    wake?.();
    wake = null;
    if (!doneSettled) {
      status = "stopped";
      settleDone(status);
    }
  };

  async function probeHealthy(): Promise<boolean> {
    try {
      const resp = await doFetch(`${upstream}/health`, {
        headers: { Origin: upstream },
        signal: AbortSignal.timeout(2_000),
      });
      // 消费响应体释放连接（探活不关心内容）
      await resp.arrayBuffer().catch(() => undefined);
      return resp.status === 200;
    } catch {
      return false;
    }
  }

  async function run(): Promise<void> {
    let round = 0;
    let presetDoneThisStint = false;
    let lastSuccessFingerprint = "";
    let lastLogged = "";
    const logOnce = (
      level: "info" | "warn",
      key: string,
      msg: string,
    ): void => {
      if (lastLogged === key) return;
      lastLogged = key;
      log[level](
        { canvasUpstream: upstream, channelPreset: status },
        msg,
      );
    };
    while (!stopped) {
      round += 1;
      const healthy = await probeHealthy();
      if (stopped) return;
      if (healthy && !presetDoneThisStint) {
        const baseUrl = opts.shellPort
          ? `http://127.0.0.1:${opts.shellPort}/v1`
          : canvasChannelBaseUrl(mc);
        const fingerprint = createHash("sha256")
          .update(`${baseUrl}\u0000${mc.adminKey}`)
          .digest("hex");
        const result = await ensureCanvasChannel(mc, {
          shellPort: opts.shellPort,
          fetchImpl: doFetch,
          keyNeedsWrite: fingerprint !== lastSuccessFingerprint,
        });
        if (stopped) return;
        status = result;
        if (result === "ok" || result.startsWith("ok-no-key")) {
          presetDoneThisStint = true;
          lastSuccessFingerprint = fingerprint;
          logOnce(
            "info",
            `ok:${result}`,
            `modules/canvas: 渠道预置完成（muse2api 三模型指 ${baseUrl}，补缺不覆盖）`,
          );
          settleDone(status);
          await sleep(healthPollMs);
          continue;
        }
        logOnce(
          "warn",
          `error:${result}`,
          "modules/canvas: 渠道预置失败，将退让重试（不阻塞主服务）",
        );
      } else if (healthy) {
        await sleep(healthPollMs);
        continue;
      } else {
        presetDoneThisStint = false;
        status = `waiting:画布未就绪（${upstream}/health 未通），就绪后自动预置渠道`;
        logOnce(
          "warn",
          "waiting",
          "modules/canvas: 画布未就绪，渠道预置等待重试（不阻塞主服务）",
        );
      }
      if (round >= maxAttempts) {
        log.warn(
          { canvasUpstream: upstream, channelPreset: status },
          "modules/canvas: 渠道预置达到重试上限，停止自动预置（主服务不受影响）",
        );
        settleDone(status);
        return;
      }
      await sleep(
        retryDelays[Math.min(round - 1, retryDelays.length - 1)] ?? 30_000,
      );
    }
  }

  const controller: PresetController = {
    done,
    status: () => status,
    stop,
    start(): void {
      if (started || stopped) return;
      started = true;
      if (status.startsWith("skipped:")) return;
      // detached：预置循环永不阻塞 ready/listen，异常只落日志
      void run().catch((e: unknown) => {
        status = `error:${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`;
        log.warn(
          { err: e, canvasUpstream: upstream },
          "modules/canvas: 渠道预置循环异常退出（不阻塞主服务）",
        );
        settleDone(status);
      });
    },
  };
  app.addHook("onClose", async () => {
    stop();
  });
  return controller;
}

function presetControllerFor(
  app: FastifyInstance,
  mc: ModuleContext,
  opts: CanvasChannelPresetOptions,
): PresetController {
  const existing = presetControllers.get(app);
  if (existing) return existing;
  const controller = createPresetController(app, mc, opts);
  presetControllers.set(app, controller);
  return controller;
}

/**
 * 启动钩子（主代理集成签名）：挂 onReady，服务就绪后自动探活
 * 画布并预置渠道。registerCanvas 内部已调用，主代理显式再调
 * 只会拿到同一 handle（首个 opts 生效），不会双跑。
 * 若调用时服务已在监听，立即启动（onReady 不会再触发）。
 */
export function installCanvasChannelPresetHook(
  app: FastifyInstance,
  mc: ModuleContext,
  opts: CanvasChannelPresetOptions = {},
): CanvasChannelPresetHandle {
  const controller = presetControllerFor(app, mc, opts);
  if (app.server.listening) {
    controller.start();
  } else {
    app.addHook("onReady", async () => {
      controller.start();
    });
  }
  return controller;
}

/**
 * 守护路径直启（主代理集成签名）：自有守护确认画布子进程已
 * 拉起（或 listen 完成后）调用，立即探活预置，不等 onReady。
 * 与 installCanvasChannelPresetHook 同 app 去重。
 */
export function startCanvasChannelPreset(
  app: FastifyInstance,
  mc: ModuleContext,
  opts: CanvasChannelPresetOptions = {},
): CanvasChannelPresetHandle {
  const controller = presetControllerFor(app, mc, opts);
  controller.start();
  return controller;
}

const SAME_ORIGIN_PAGES = [
  "/create",
  "/canvas",
  "/assets",
  "/prompts",
  "/skills",
  "/extensions",
] as const;
const SAME_ORIGIN_API = [
  "/api/storage",
  "/api/storage-inspection",
  "/api/channels",
  "/api/models",
  "/api/plugins",
  "/api/assets",
  "/api/workspace-config",
  "/api/network",
  "/api/archive",
  "/api/tools",
] as const;
const SAME_ORIGIN_STATIC = [
  "/assets/",
  "/icons/",
  "/plugins/",
  "/agents/",
  "/sponsors/",
  "/__plugin_modules__/",
] as const;
const SAME_ORIGIN_FILES = [
  "/logo.svg",
  "/config.js",
  "/plugin-files-sw.js",
] as const;
export const CANVAS_WS_PATHS = ["/events", "/api/storage/events"] as const;

export interface CanvasProxyRoute {
  method: string[];
  url: string;
}

/**
 * 同源代理路由表（已按 url 合并方法、去重）。
 * 页面表 /assets 与静态表 /assets/ 都覆盖 GET/HEAD /assets/*，
 * 旧实现逐表注册会撞 FST_ERR_DUPLICATED_ROUTE 并打警告；
 * 先合并再注册是根因修复，导出供测试断言无重复 (method,url)。
 */
export function canvasProxyRoutes(): CanvasProxyRoute[] {
  const byUrl = new Map<string, Set<string>>();
  const add = (methods: readonly string[], url: string): void => {
    let set = byUrl.get(url);
    if (!set) {
      set = new Set();
      byUrl.set(url, set);
    }
    for (const m of methods) set.add(m);
  };
  for (const base of SAME_ORIGIN_PAGES) {
    add(["GET", "HEAD"], base);
    add(["GET", "HEAD", "POST"], `${base}/*`);
  }
  for (const base of SAME_ORIGIN_API) {
    const methods = [
      "GET",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "OPTIONS",
      "HEAD",
    ] as const;
    add(methods, base);
    add(methods, `${base}/*`);
  }
  for (const base of SAME_ORIGIN_STATIC) {
    add(["GET", "HEAD"], `${base}*`);
  }
  for (const file of SAME_ORIGIN_FILES) {
    add(["GET", "HEAD"], file);
  }
  return [...byUrl.entries()].map(([url, methods]) => ({
    url,
    method: [...methods],
  }));
}

function upstreamHeaders(
  req: FastifyRequest,
  upstream: URL,
): Record<string, string> {
  const origin = upstream.origin;
  const drop = new Set([
    "host",
    "origin",
    "cookie",
    "authorization",
    "x-api-key",
    "connection",
    "keep-alive",
    "content-length",
    "accept-encoding",
    "if-none-match",
    "if-modified-since",
  ]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    const lk = k.toLowerCase();
    if (drop.has(lk)) continue;
    let value = Array.isArray(v) ? v.join(", ") : v;
    if (lk === "referer") {
      try {
        const u = new URL(value);
        value = origin + (u.pathname || "/") + (u.search || "");
      } catch {
        value = origin + "/";
      }
    }
    out[k] = value;
  }
  out.Host = upstream.host;
  if (req.headers.origin) out.Origin = origin;
  out["Accept-Encoding"] = "identity";
  return out;
}

function requestBodyBytes(req: FastifyRequest): Buffer | null {
  const body = req.body as unknown;
  if (body === undefined || body === null) return null;
  if (Buffer.isBuffer(body)) return body.length ? body : null;
  if (typeof body === "string") return body ? Buffer.from(body) : null;
  if (typeof (body as { pipe?: unknown }).pipe === "function") return null;
  return Buffer.from(JSON.stringify(body));
}

const LOCAL_MIME: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".css": "text/css",
  ".js": "text/javascript",
  ".json": "application/json",
};

/** 工作台自有静态优先（如 /assets/icons/*），同 Python/skeleton 口径。 */
function serveLocalStatic(
  mc: ModuleContext,
  req: FastifyRequest,
  reply: FastifyReply,
): boolean {
  if (!mc.webDir || (req.method !== "GET" && req.method !== "HEAD")) {
    return false;
  }
  const pathname = decodeURIComponent((req.raw.url ?? req.url).split("?")[0] ?? "");
  const local = path.resolve(mc.webDir, `.${pathname}`);
  if (!local.startsWith(path.resolve(mc.webDir) + path.sep)) return false;
  try {
    if (!existsSync(local) || !statSync(local).isFile()) return false;
  } catch {
    return false;
  }
  const type =
    LOCAL_MIME[path.extname(local).toLowerCase()] ?? "application/octet-stream";
  reply.type(type);
  if (req.method === "HEAD") {
    void reply.send();
  } else {
    void reply.send(createReadStream(local));
  }
  return true;
}

export async function registerCanvas(
  app: FastifyInstance,
  mc: ModuleContext,
): Promise<void> {
  const upstream = new URL(mc.canvasUpstream);

  async function proxy(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply> {
    if (serveLocalStatic(mc, req, reply)) return reply;
    const verdict = await authorize(mc, "canvas", req, reply);
    if (!verdict.ok) {
      if (verdict.handled || reply.sent) return reply;
      return reply
        .code(verdict.status)
        .send({ detail: verdict.message || "请先用管理密码登录工作台，或携带管理密钥" });
    }
    const targetPath = req.raw.url ?? req.url;
    const body = requestBodyBytes(req);
    const bodyStream =
      req.body && typeof (req.body as { pipe?: unknown }).pipe === "function"
        ? (req.body as NodeJS.ReadableStream)
        : null;
    const headers = upstreamHeaders(req, upstream);
    if (body) headers["content-length"] = String(body.length);
    const transport = upstream.protocol === "https:" ? https : http;

    return new Promise<FastifyReply>((resolve) => {
      const upstreamReq = transport.request(
        {
          protocol: upstream.protocol,
          hostname: upstream.hostname,
          port: upstream.port || (upstream.protocol === "https:" ? 443 : 80),
          method: req.method,
          path: targetPath,
          headers,
        },
        (upstreamResp) => {
          const status = upstreamResp.statusCode ?? 502;
          const respHeaders: Record<string, string | string[]> = {};
          const skip = new Set([
            "content-length",
            "content-encoding",
            "transfer-encoding",
            "connection",
            "keep-alive",
          ]);
          for (const [k, v] of Object.entries(upstreamResp.headers)) {
            if (v === undefined || skip.has(k.toLowerCase())) continue;
            respHeaders[k] = v;
          }
          const contentType = String(
            upstreamResp.headers["content-type"] ?? "",
          );
          reply.hijack();
          if (contentType.includes("text/html") && status === 200 && req.method !== "HEAD") {
            const chunks: Buffer[] = [];
            upstreamResp.on("data", (c: Buffer) => chunks.push(c));
            upstreamResp.on("end", () => {
              const raw = Buffer.concat(chunks).toString("utf-8");
              if (!raw.trim()) {
                // 上游回空 HTML（vendor ui 不完整等）明确 502，不吐空页
                reply.raw.writeHead(502, {
                  "content-type": "application/json; charset=utf-8",
                });
                reply.raw.end(JSON.stringify({
                  detail: "北晨创作内容为空：vendor 界面不完整或子进程异常，见 logs/canvas.log 与 /api/canvas-pro/status",
                }));
                resolve(reply);
                return;
              }
              const html = injectCanvasTheme(raw);
              const payload = Buffer.from(html);
              reply.raw.writeHead(status, {
                ...respHeaders,
                "content-type": "text/html; charset=utf-8",
                "content-length": String(payload.length),
              });
              reply.raw.end(payload);
              resolve(reply);
            });
            upstreamResp.on("error", () => {
              if (!reply.raw.headersSent) {
                reply.raw.writeHead(502, {
                  "content-type": "application/json; charset=utf-8",
                });
                reply.raw.end(
                  JSON.stringify({ detail: "北晨创作反代失败：上游响应中断" }),
                );
              } else {
                reply.raw.destroy();
              }
              resolve(reply);
            });
            return;
          }
          reply.raw.writeHead(status, respHeaders);
          if (req.method === "HEAD") {
            upstreamResp.resume();
            reply.raw.end();
            resolve(reply);
            return;
          }
          upstreamResp.pipe(reply.raw);
          upstreamResp.on("end", () => resolve(reply));
          upstreamResp.on("error", () => {
            reply.raw.destroy();
            resolve(reply);
          });
        },
      );
      upstreamReq.on("error", (e) => {
        if (reply.sent || reply.raw.headersSent) {
          reply.raw.destroy();
          resolve(reply);
          return;
        }
        resolve(
          reply.code(502).send({
            detail: `北晨创作服务未就绪（unavailable）：上游 ${upstream.origin} 连接失败：${e.message}`,
          }),
        );
      });
      // 长请求（生成类 API/SSE）不设短超时；连接建立失败由 error 事件报 502
      upstreamReq.setTimeout(0);
      if (bodyStream) {
        // multipart/octet-stream 原始 stream 直透上游，不缓冲
        bodyStream.pipe(upstreamReq);
      } else {
        if (body) upstreamReq.write(body);
        upstreamReq.end();
      }
    });
  }

  const routeOpts = { bodyLimit: 256 * 1024 * 1024 };
  // 路由表先合并去重（canvasProxyRoutes），再逐条注册；
  // 骨架已注册的同名路由用 hasRoute 预检跳过，不靠抛错+警告兜底
  for (const { method, url } of canvasProxyRoutes()) {
    const fresh = method.filter(
      (m) => !app.hasRoute({ method: m as never, url }),
    );
    if (fresh.length === 0) {
      app.log.info(
        { url, method },
        "modules/canvas: 路由已由骨架注册，跳过同源代理注册",
      );
      continue;
    }
    if (fresh.length !== method.length) {
      app.log.info(
        { url, skipped: method.filter((m) => !fresh.includes(m)) },
        "modules/canvas: 部分方法已由骨架注册，仅注册其余方法",
      );
    }
    app.route({
      method: fresh as never,
      url,
      ...routeOpts,
      handler: proxy,
    });
  }

  // 渠道预置自动调用：onReady 后探活画布并预置（失败不阻塞主服务）
  installCanvasChannelPresetHook(app, mc);

  // ---- WS Upgrade 原始透传（/events、/api/storage/events）----
  const onUpgrade = (
    req: http.IncomingMessage,
    socket: net.Socket,
    head: Buffer,
  ): void => {
    const url = req.url ?? "";
    const pathname = url.split("?")[0];
    if (!CANVAS_WS_PATHS.includes(pathname as (typeof CANVAS_WS_PATHS)[number])) {
      return; // 非画布 WS 交给骨架其它监听者，不拦截
    }
    void (async () => {
      // 构造最小 FastifyRequest 形态供 authorize/ctx.auth 读取 headers
      const fakeReq = {
        headers: req.headers,
        method: req.method ?? "GET",
        url,
        raw: req,
      } as unknown as FastifyRequest;
      const fakeReplyState = { sent: false, statusCode: 200 };
      const fakeReply = {
        get sent() {
          return fakeReplyState.sent;
        },
        get statusCode() {
          return fakeReplyState.statusCode;
        },
        header() {
          return fakeReply;
        },
        code(c: number) {
          fakeReplyState.statusCode = c;
          return fakeReply;
        },
        send() {
          fakeReplyState.sent = true;
          return fakeReply;
        },
      } as unknown as FastifyReply;
      const verdict = await authorize(mc, "canvas", fakeReq, fakeReply);
      if (!verdict.ok) {
        socket.write(
          "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
        socket.destroy();
        return;
      }
      const port =
        Number(upstream.port) || (upstream.protocol === "https:" ? 443 : 80);
      const upstreamSocket = net.connect(port, upstream.hostname, () => {
        const drop = new Set([
          "host",
          "origin",
          "cookie",
          "authorization",
          "x-api-key",
        ]);
        const lines = [`${req.method ?? "GET"} ${url} HTTP/1.1`];
        lines.push(`Host: ${upstream.host}`);
        lines.push(`Origin: ${upstream.origin}`);
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined || drop.has(k.toLowerCase())) continue;
          lines.push(`${k}: ${Array.isArray(v) ? v.join(", ") : v}`);
        }
        lines.push("", "");
        upstreamSocket.write(lines.join("\r\n"));
        if (head.length > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(socket);
        socket.pipe(upstreamSocket);
      });
      upstreamSocket.on("error", () => {
        if (!socket.destroyed) {
          try {
            socket.write(
              "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            );
          } catch {
            /* 已断开 */
          }
          socket.destroy();
        }
      });
      socket.on("error", () => upstreamSocket.destroy());
    })();
  };
  // 骨架 app.ts 已注册画布 WS 代理时不重复注册（双监听会双连上游）；
  // 独立使用 registerModules 时由本模块兜底注册
  if (app.server.listenerCount("upgrade") === 0) {
    app.server.on("upgrade", onUpgrade);
    app.addHook("onClose", async () => {
      app.server.off("upgrade", onUpgrade);
    });
  }
}
