/**
 * 前端缓存失效：部署戳（.beichen-commit 短 hash）作版本号贯穿全部前端 JS。
 * 此前只有 index.html 入口 app.js 带 ?v=，子模块 import（ApiDocs.js 等）
 * 无版本号，浏览器缓存旧模块导致服务器已更新、页面仍跑旧代码。
 * 无部署戳（本地开发）时按 shell js/css/index 内容哈希，改文件即换版。
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { deployStampHead } from "./updater.js";

export function buildVersion(rootDir: string, webDir: string): string {
  const stamp = deployStampHead(rootDir);
  if (stamp) return stamp;
  const h = createHash("sha256");
  const walk = (dir: string): void => {
    let entries: string[] = [];
    try { entries = readdirSync(dir).sort(); } catch { return; }
    for (const name of entries) {
      if (name === "vendor" || name === "assets") continue;
      const p = join(dir, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p);
      else if ([".js", ".css", ".html"].includes(extname(name))) {
        h.update(p.slice(webDir.length));
        h.update(readFileSync(p));
      }
    }
  };
  if (existsSync(webDir)) walk(webDir);
  return h.digest("hex").slice(0, 12);
}

/** 相对模块 import/export/dynamic import 统一加 ?v=<部署戳>，传递到全部子模块。 */
export function rewriteModuleImports(code: string, ver: string): string {
  if (!ver) return code;
  const add = (_m: string, pre: string, spec: string, quote: string) =>
    spec.includes("?") ? `${pre}${spec}${quote}` : `${pre}${spec}?v=${ver}${quote}`;
  return code
    .replace(/(from\s*["'])(\.{1,2}\/[^"']+\.js)(["'])/g, add)
    .replace(/(import\s*["'])(\.{1,2}\/[^"']+\.js)(["'])/g, add)
    .replace(/(import\s*\(\s*["'])(\.{1,2}\/[^"']+\.js)(["'])/g, add);
}

/** index.html：入口 css/js 加 ?v=，并注入构建号供确认加载新版
 *  （meta[name=beichen-build] / window.__BEICHEN_BUILD__ / 响应头 x-beichen-build）。 */
export function stampIndexHtml(html: string, ver: string): string {
  const stamped = html.replace(
    /((?:href|src)="(?:css|js)\/[^"?]+\.(?:css|js))"/g,
    `$1?v=${ver}"`,
  );
  const marker = `<meta name="beichen-build" content="${ver}">` +
    `<script>window.__BEICHEN_BUILD__=${JSON.stringify(ver)};</script>`;
  return stamped.includes("</head>")
    ? stamped.replace("</head>", `${marker}\n</head>`)
    : marker + stamped;
}
