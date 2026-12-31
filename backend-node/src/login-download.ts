/** 账号登录器 exe 下载：本地包内优先，服务器形态从 GitHub Release 取。
 * Release 有独立资产 muse-account-login.exe 直接下；旧 Release 只有绿色包
 * zip 时下载后抽出包根 Muse账号登录器.exe 缓存到 data/downloads/。
 * 缓存带版本标记（.login-exe-tag = v<VERSION>）：代码更新后旧缓存自动
 * 失效重取，不会新版发了服务器还一直发旧 exe；取不到新版时回退旧缓存。 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { REPO } from "./updater.js";

export const LOGIN_EXE_NAME = "Muse账号登录器.exe";
const RELEASE_ASSET = "muse-account-login.exe";
const GREEN_ZIP = "muse2api-green-windows.zip";

export function localLoginExe(rootDir: string, dataDir: string): string {
  const candidates = [
    join(rootDir, LOGIN_EXE_NAME),
    join(rootDir, "launcher", "account-login", LOGIN_EXE_NAME),
  ];
  for (const p of candidates) {
    try {
      if (existsSync(p) && statSync(p).isFile() && statSync(p).size > 0) return p;
    } catch { /* 继续找 */ }
  }
  return "";
}

/** 最小 zip 读取：中央目录定位条目，stored/deflate 两种压缩。 */
export function extractZipEntry(zip: Buffer, entryName: string): Buffer | null {
  // EOCD 从尾部找（注释最长 64K）
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65536); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = zip.readUInt16LE(eocd + 10);
  let off = zip.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && off + 46 <= zip.length; n++) {
    if (zip.readUInt32LE(off) !== 0x02014b50) return null;
    const method = zip.readUInt16LE(off + 10);
    const compSize = zip.readUInt32LE(off + 20);
    const nameLen = zip.readUInt16LE(off + 28);
    const extraLen = zip.readUInt16LE(off + 30);
    const commentLen = zip.readUInt16LE(off + 32);
    const localOff = zip.readUInt32LE(off + 42);
    const name = zip.subarray(off + 46, off + 46 + nameLen).toString("utf-8");
    if (name === entryName || name.endsWith(`/${entryName}`)) {
      if (zip.readUInt32LE(localOff) !== 0x04034b50) return null;
      const lNameLen = zip.readUInt16LE(localOff + 26);
      const lExtraLen = zip.readUInt16LE(localOff + 28);
      const start = localOff + 30 + lNameLen + lExtraLen;
      const comp = zip.subarray(start, start + compSize);
      if (method === 0) return Buffer.from(comp);
      if (method === 8) return inflateRawSync(comp);
      return null;
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

async function fetchBytes(url: string): Promise<Buffer> {
  const r = await fetch(url, {
    headers: { "User-Agent": "beichen-workbench" },
    redirect: "follow",
    signal: AbortSignal.timeout(180000),
  });
  if (!r.ok) throw new Error(`下载失败 HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

/** 取登录器 exe 字节：包内 → 版本对齐的缓存 → Release 最新（回写缓存）。 */
export async function loginExeBytes(
  rootDir: string,
  dataDir: string,
): Promise<Buffer> {
  const local = localLoginExe(rootDir, dataDir);
  if (local) return readFileSync(local);
  const cachePath = join(dataDir, "downloads", LOGIN_EXE_NAME);
  const tagPath = join(dataDir, "downloads", ".login-exe-tag");
  let wantTag = "";
  try {
    wantTag = "v" + readFileSync(join(rootDir, "VERSION"), "utf-8").trim();
  } catch { /* 无 VERSION 时不认缓存版本，照常取最新 */ }
  const hasCache = existsSync(cachePath) && statSync(cachePath).size > 0;
  if (hasCache && wantTag) {
    try {
      if (readFileSync(tagPath, "utf-8").trim() === wantTag)
        return readFileSync(cachePath);
    } catch { /* 无标记的旧缓存视为过期，下面重取 */ }
  }
  try {
    const api = await fetch(
      `https://api.github.com/repos/${REPO}/releases/latest`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "beichen-workbench",
        },
        signal: AbortSignal.timeout(15000),
      },
    );
    if (!api.ok) throw new Error(`查 GitHub Release 失败 HTTP ${api.status}`);
    const rel = (await api.json()) as {
      tag_name?: string;
      assets?: Array<{ name: string; browser_download_url: string }>;
    };
    const assets = rel.assets ?? [];
    const direct = assets.find((a) => a.name === RELEASE_ASSET);
    let exe: Buffer;
    if (direct) {
      exe = await fetchBytes(direct.browser_download_url);
    } else {
      const green = assets.find((a) => a.name === GREEN_ZIP);
      if (!green) throw new Error("最新 Release 里没有登录器 exe 也没有绿色包");
      const zip = await fetchBytes(green.browser_download_url);
      const got = extractZipEntry(zip, LOGIN_EXE_NAME);
      if (!got?.length) throw new Error("绿色包里没找到登录器 exe");
      exe = got;
    }
    try {
      mkdirSync(join(dataDir, "downloads"), { recursive: true });
      writeFileSync(cachePath, exe);
      // 只有 Release 版本与当前代码对齐才标记缓存有效；Release 还没
      // 跟上时不标记，下次下载继续尝试取新版
      if (wantTag && rel.tag_name === wantTag) writeFileSync(tagPath, wantTag);
      else rmSync(tagPath, { force: true });
    } catch { /* 缓存失败不挡下载 */ }
    return exe;
  } catch (e) {
    if (hasCache) return readFileSync(cachePath); // 取新版失败回退旧缓存
    throw e;
  }
}
