#!/usr/bin/env node
/**
 * 构建前运行：从微软官方 NuGet 取 WebView2Loader.dll (x64)，
 * 生成 webview2_loader_bytes.h 嵌入 exe，保持单文件分发。
 * （原 fetch_webview2_loader.py 的 Node 等价实现。）
 * 用法：node fetch-webview2-loader.mjs [--force]；生成物不进 git。
 */
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const VERSION = "1.0.2903.40";
const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "webview2_loader_bytes.h");

function zipEntry(buf, wanted) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 65557; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("zip 格式无法识别");
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString("utf-8", off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;
    if (name !== wanted) continue;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(start, start + compSize);
    return method === 0 ? Buffer.from(comp) : inflateRawSync(comp);
  }
  return null;
}

if (existsSync(OUT) && !process.argv.includes("--force")) {
  console.log("已有 webview2_loader_bytes.h，跳过下载（--force 强制重取）");
  process.exit(0);
}
const url = `https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/${VERSION}`;
console.log(`下载 WebView2 SDK ${VERSION} …`);
const resp = await fetch(url, { signal: AbortSignal.timeout(120_000) });
if (!resp.ok) throw new Error(`下载失败 HTTP ${resp.status}: ${url}`);
const dll = zipEntry(Buffer.from(await resp.arrayBuffer()), "build/native/x64/WebView2Loader.dll");
if (!dll) throw new Error("NuGet 包里没找到 x64 WebView2Loader.dll");
const lines = [
  "// 由 fetch-webview2-loader.mjs 生成，勿手改、勿进 git。",
  "static const unsigned char kWebView2LoaderDll[] = {",
];
for (let i = 0; i < dll.length; i += 16) {
  lines.push("  " + [...dll.subarray(i, i + 16)].map((b) => `0x${b.toString(16).toUpperCase().padStart(2, "0")}`).join(",") + ",");
}
lines.push("};");
writeFileSync(OUT, lines.join("\n") + "\n");
console.log(`已生成 webview2_loader_bytes.h（loader ${dll.length} 字节），再用 build-exe.mjs 构建。`);
