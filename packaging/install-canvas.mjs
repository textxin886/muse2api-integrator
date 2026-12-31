#!/usr/bin/env node
/**
 * 安装专业画布 infinite-canvas 到 vendor/，并内嵌官方 Node 运行时。
 * （原 packaging/install_canvas.py 的 Node 等价实现，Python 已删除。）
 *
 * 三形态共用同一套布局（只维护一套代码，CI/服务器/绿色包都跑本脚本）：
 *   vendor/infinite-canvas/node_modules/@basketikun/infinite-canvas/dist/index.js
 *   runtime/node/node.exe（Windows）或 runtime/node/bin/node（Linux）+ LICENSE
 *   data/canvas-pro/            画布数据目录（运行时生成，不进包/不进 git）
 *
 * 版本锁定：@basketikun/infinite-canvas@1.0.0（MIT，保留其 LICENSE 与
 * basketikun 版权声明，见 vendor/THIRD_PARTY_NOTICES.md）；
 * Node v22.24.0 官方二进制，下载后按写死的 SHA-256 校验（与 nodejs.org
 * SHASUMS256.txt 一致），只抽 node 二进制 + LICENSE 进包，不带 npm/corepack。
 *
 * 用法：
 *   node packaging/install-canvas.mjs [--root <包根目录>] [--platform windows|linux]
 *       [--system-node]   用系统/宝塔面板已装的 Node>=22，不内嵌 runtime/node
 *       [--skip-node]     只装 vendor（CI 已有 Node 时也可单独验 vendor）
 *       [--force]         删掉已有 vendor/node_modules 与 lock 后重装
 *
 * 注意：必须把 infinite-canvas 作为依赖装进 vendor 目录，不能在包目录里
 * 直接 npm install——其 package.json 的 devDependencies 含未发布的
 * @infinite-canvas/* 工作区包，npm 解析时会 404（--omit=dev 也一样）。
 * 内嵌 Node 归档解压：zip 用内置最小解压器；linux tar.xz 用系统 tar。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

export const CANVAS_PKG = "@basketikun/infinite-canvas";
export const CANVAS_VER = "1.0.0";
export const NODE_VER = "22.24.0";
export const NODE_MIN = 22;
// 官方归档 SHA-256（nodejs.org/dist/v22.24.0/SHASUMS256.txt，2026-12-31 核对）
const NODE_ARCHIVES = {
  windows: [
    "node-v22.24.0-win-x64.zip",
    "4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366",
  ],
  linux: [
    "node-v22.24.0-linux-x64.tar.xz",
    "d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2",
  ],
};
export const VENDOR_REL = join("vendor", "infinite-canvas");
export const ENTRY_REL = join(
  VENDOR_REL,
  "node_modules",
  "@basketikun",
  "infinite-canvas",
  "dist",
  "index.js",
);

export function hostPlatform() {
  return process.platform === "win32" ? "windows" : "linux";
}

export function runtimeNode(root, platform) {
  return platform === "windows"
    ? join(root, "runtime", "node", "node.exe")
    : join(root, "runtime", "node", "bin", "node");
}

export function nodeVersion(node) {
  try {
    const r = spawnSync(String(node), ["--version"], {
      encoding: "utf-8",
      timeout: 15000,
    });
    const v = (r.stdout || "").trim().replace(/^v/, "");
    const parts = v.split(".").map((x) => Number.parseInt(x, 10));
    return parts.every((x) => Number.isFinite(x)) && parts.length ? parts : null;
  } catch {
    return null;
  }
}

function which(cmd) {
  const r = spawnSync(
    process.platform === "win32" ? "where" : "which",
    [cmd],
    { encoding: "utf-8" },
  );
  const first = (r.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
  return r.status === 0 && first ? first : null;
}

/** 检测顺序：环境变量 > 包内 runtime/node > 系统 PATH。只认 >=22。 */
export function findNode(root, platform) {
  const cands = [
    ["CANVAS_PRO_NODE", process.env.CANVAS_PRO_NODE || null],
    ["runtime/node", runtimeNode(root, platform)],
    ["PATH", which("node")],
  ];
  const seen = [];
  for (const [src, cand] of cands) {
    if (!cand) continue;
    if (src === "runtime/node" && !existsSync(cand)) continue;
    const ver = nodeVersion(cand);
    if (ver && ver[0] >= NODE_MIN) {
      return { node: cand, detail: `${src}: ${cand} v${ver.join(".")}` };
    }
    seen.push(`${src}=${cand} 版本=${ver ? ver.join(".") : "无"}`);
  }
  return {
    node: null,
    detail: `无可用 Node>=22（${seen.join("; ") || "未找到 node"}）`,
  };
}

async function downloadNodeArchive(platform, tmp) {
  const [name, sha] = NODE_ARCHIVES[platform];
  const dst = join(tmp, name);
  if (!existsSync(dst)) {
    const url = `https://nodejs.org/dist/v${NODE_VER}/${name}`;
    console.log(`[canvas] 下载官方 Node v${NODE_VER}: ${url}`);
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`[canvas] 下载失败 HTTP ${resp.status}: ${url}`);
    writeFileSync(dst, Buffer.from(await resp.arrayBuffer()));
  }
  const got = createHash("sha256").update(readFileSync(dst)).digest("hex");
  if (got !== sha) {
    throw new Error(
      `[canvas] Node 归档 SHA-256 校验失败: ${name}\n  期望 ${sha}\n  实际 ${got}（已中止，不使用该文件）`,
    );
  }
  console.log(`[canvas] Node 归档校验通过: ${name} sha256=${sha.slice(0, 16)}…`);
  return dst;
}

/** 最小 zip 解压（store/deflate），防路径穿越。want(name) 选择性解压。 */
function extractZip(archive, outDir, want = () => true) {
  const buf = readFileSync(archive);
  // 找 End Of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 65557; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error(`[canvas] zip 格式无法识别: ${archive}`);
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error("[canvas] zip 中央目录损坏");
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString("utf-8", off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/") || !want(name)) continue;
    const dst = resolve(outDir, name);
    if (!dst.startsWith(resolve(outDir) + sep)) {
      throw new Error(`[canvas] zip 条目路径穿越，已中止: ${name}`);
    }
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? comp : method === 8 ? inflateRawSync(comp) : null;
    if (!data) throw new Error(`[canvas] zip 不支持的压缩方法 ${method}: ${name}`);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, data);
  }
}

/**
 * 选择性解官方归档到 tmp/extracted（只抽需要的成员，避免整包解压
 * 占满临时盘）：needNpm 时多抽 npm 目录。返回顶层目录。
 * 成员相对路径（去顶层目录后）：windows node.exe/LICENSE/node_modules/npm/**
 * linux bin/node、LICENSE、lib/node_modules/npm/**
 */
async function extractedNodeDir(platform, tmp, needNpm = false) {
  const archive = await downloadNodeArchive(platform, tmp);
  const out = join(tmp, needNpm ? "extracted-npm" : "extracted");
  const relWant = (rel) => {
    if (platform === "windows") {
      return rel === "node.exe" || rel === "LICENSE" ||
        (needNpm && rel.startsWith("node_modules/npm/"));
    }
    return rel === "bin/node" || rel === "LICENSE" ||
      (needNpm && rel.startsWith("lib/node_modules/npm/"));
  };
  if (!existsSync(out)) {
    mkdirSync(out, { recursive: true });
    if (platform === "windows") {
      extractZip(archive, out, (name) => relWant(name.split("/").slice(1).join("/")));
    } else {
      const top = `node-v${NODE_VER}-linux-x64`;
      const members = [`${top}/bin/node`, `${top}/LICENSE`];
      if (needNpm) members.push(`${top}/lib/node_modules/npm`);
      const r = spawnSync("tar", ["-xJf", archive, "-C", out, ...members], {
        encoding: "utf-8",
      });
      if (r.status !== 0) {
        throw new Error(
          `[canvas] 解压 Node 归档失败（需要系统 tar + xz）: ${r.stderr || r.stdout || ""}`,
        );
      }
    }
  }
  const tops = readdirSync(out).filter((d) => statSync(join(out, d)).isDirectory());
  if (tops.length !== 1) throw new Error("[canvas] Node 归档顶层目录异常");
  return join(out, tops[0]);
}

async function ensureEmbeddedNode(root, platform, tmp) {
  const dst = runtimeNode(root, platform);
  if (existsSync(dst) && platform === hostPlatform()) {
    const ver = nodeVersion(dst);
    if (ver && ver[0] >= NODE_MIN) {
      console.log(`[canvas] 包内 Node 已存在: ${dst} v${ver.join(".")}`);
      return dst;
    }
  }
  const top = await extractedNodeDir(platform, tmp);
  const member = platform === "windows" ? join(top, "node.exe") : join(top, "bin", "node");
  if (!existsSync(member)) throw new Error(`[canvas] 归档里没找到 ${member}`);
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(member, dst);
  const lic = join(top, "LICENSE");
  if (existsSync(lic)) {
    copyFileSync(lic, join(root, "runtime", "node", "LICENSE"));
  }
  if (platform !== "windows") chmodSync(dst, 0o755);
  console.log(
    `[canvas] 已内嵌 Node v${NODE_VER}: ${dst} (${Math.floor(statSync(dst).size / 1048576)}MB)`,
  );
  return dst;
}

async function npmCommand(platform, tmp, node) {
  const npm = which(process.platform === "win32" ? "npm.cmd" : "npm") || which("npm");
  if (npm && platform === hostPlatform()) return [npm];
  if (!node) {
    throw new Error(
      "[canvas] 无 npm 且无可用 Node，无法安装 vendor；请先装 Node>=22 或去掉 --system-node/--skip-node",
    );
  }
  const top = await extractedNodeDir(platform, tmp, true);
  const prefix =
    platform === "windows"
      ? join(top, "node_modules", "npm")
      : join(top, "lib", "node_modules", "npm");
  const cli = join(prefix, "bin", "npm-cli.js");
  if (!existsSync(cli)) throw new Error("[canvas] 官方归档里没抽到 npm，无法安装 vendor");
  return [String(node), cli];
}

function walk(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

function trimVendor(vendor, platform) {
  let freed = 0;
  const nm = join(vendor, "node_modules");
  for (const p of walk(nm)) {
    if (p.endsWith(".map")) {
      freed += statSync(p).size;
      rmSync(p);
    }
  }
  const keep = platform === "windows" ? "win32-x64" : "linux-x64";
  const dirs = [];
  (function collect(d) {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const p = join(d, e.name);
      if (e.name === "prebuilds") dirs.push(p);
      else collect(p);
    }
  })(nm);
  for (const pre of dirs) {
    for (const e of readdirSync(pre, { withFileTypes: true })) {
      if (e.isDirectory() && e.name !== keep) {
        const p = join(pre, e.name);
        freed += walk(p).reduce((s, f) => s + statSync(f).size, 0);
        rmSync(p, { recursive: true, force: true });
      }
    }
  }
  return freed;
}

function writeNotices(root, vendor) {
  const nm = join(vendor, "node_modules");
  const rows = new Map();
  for (const pj of walk(nm).filter((p) => p.endsWith("package.json"))) {
    const rel = relative(nm, pj).split(sep);
    if (rel.length !== 2 && rel.length !== 3) continue;
    let d;
    try {
      d = JSON.parse(readFileSync(pj, "utf-8"));
    } catch {
      continue;
    }
    let lic = d.license || d.licenses || "见包内 LICENSE";
    if (Array.isArray(lic)) {
      lic = lic.map((x) => (x && typeof x === "object" ? x.type || String(x) : String(x))).join(", ");
    }
    const name = d.name || rel[0];
    rows.set(`${name}@${d.version || "?"}`, [name, d.version || "?", String(lic)]);
  }
  const lines = [
    "# 第三方组件声明（专业画布）",
    "",
    `- 专业画布：${CANVAS_PKG}@${CANVAS_VER}，MIT License，Copyright (c) 2026 basketikun。完整许可文本见 \`infinite-canvas/node_modules/@basketikun/infinite-canvas/LICENSE\`，随包保留、不得删除。`,
    `- Node.js 运行时：v${NODE_VER} 官方二进制（绿色包/内嵌形态），许可文本见 \`../runtime/node/LICENSE\`。`,
    "- 以下为画布的生产依赖（npm 安装时生成清单，各包 LICENSE 在其目录内）：",
    "",
    "| 包 | 版本 | 许可 |",
    "|---|---|---|",
    ...[...rows.values()].sort().map(([n, v, lic]) => `| ${n} | ${v} | ${lic} |`),
  ];
  writeFileSync(join(root, "vendor", "THIRD_PARTY_NOTICES.md"), lines.join("\n") + "\n");
}

function installVendor(root, platform, npmCmd, force) {
  const vendor = join(root, VENDOR_REL);
  mkdirSync(vendor, { recursive: true });
  writeFileSync(
    join(vendor, "package.json"),
    JSON.stringify(
      {
        name: "muse2api-canvas-vendor",
        private: true,
        description: "专业画布 vendor：锁定版本，勿手改；重装跑 packaging/install-canvas.mjs",
        dependencies: { [CANVAS_PKG]: CANVAS_VER },
      },
      null,
      2,
    ) + "\n",
  );
  if (force) {
    rmSync(join(vendor, "node_modules"), { recursive: true, force: true });
    rmSync(join(vendor, "package-lock.json"), { force: true });
  }
  console.log(`[canvas] npm 安装 ${CANVAS_PKG}@${CANVAS_VER} -> ${vendor}`);
  const r = spawnSync(
    npmCmd[0],
    [...npmCmd.slice(1), "install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: vendor, stdio: "inherit", shell: process.platform === "win32" && npmCmd[0].endsWith(".cmd") },
  );
  if (r.status !== 0) throw new Error(`[canvas] npm install 失败，退出码 ${r.status}`);
  const entry = join(root, ENTRY_REL);
  const pkgDir = join(vendor, "node_modules", "@basketikun", "infinite-canvas");
  const ver = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf-8")).version;
  if (ver !== CANVAS_VER) throw new Error(`画布版本不符: ${ver} != ${CANVAS_VER}`);
  if (!existsSync(entry)) throw new Error(`画布入口缺失: ${entry}`);
  const lic = readFileSync(join(pkgDir, "LICENSE"), "utf-8");
  if (!lic.includes("basketikun")) throw new Error("画布 LICENSE 出处缺失，禁止出包");
  const freed = trimVendor(vendor, platform);
  writeNotices(root, vendor);
  const size = walk(vendor).reduce((s, f) => s + statSync(f).size, 0);
  console.log(
    `[canvas] vendor 完成: ${Math.floor(size / 1048576)}MB（裁剪省 ${Math.floor(freed / 1048576)}MB）`,
  );
  return vendor;
}

export async function install(root, opts = {}) {
  const platform = opts.platform || hostPlatform();
  root = resolve(root);
  mkdirSync(join(root, "data", "canvas-pro"), { recursive: true });
  // 临时目录优先工程根 tmp/（Node 归档+二进制 >100MB，系统 tmpfs 可能不够）
  const tmpBase = join(root, "tmp");
  mkdirSync(tmpBase, { recursive: true });
  const tmp = mkdtempSync(join(tmpBase, "canvas-install-"));
  try {
    let node = null;
    if (!opts.skipNode && !opts.systemNode) {
      node = await ensureEmbeddedNode(root, platform, tmp);
    }
    if (!node) {
      const found = findNode(root, platform);
      node = found.node;
      console.log(`[canvas] Node 检测: ${found.detail}`);
      if (!node && (opts.systemNode || opts.skipNode)) {
        throw new Error(
          "[canvas] 指定了系统 Node 但没检测到 Node>=22；宝塔请先装 Node>=22，或去掉该选项走内嵌运行时",
        );
      }
    }
    const npmCmd = await npmCommand(platform, tmp, node);
    installVendor(root, platform, npmCmd, Boolean(opts.force));
    return { node: node ? String(node) : null, entry: join(root, ENTRY_REL), platform };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function main(argv) {
  const args = { root: resolve(dirname(fileURLToPath(import.meta.url)), "..") };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") args.root = argv[++i];
    else if (a === "--platform") args.platform = argv[++i];
    else if (a === "--system-node") args.systemNode = true;
    else if (a === "--skip-node") args.skipNode = true;
    else if (a === "--force") args.force = true;
    else throw new Error(`未知参数: ${a}`);
  }
  if (args.platform && !["windows", "linux"].includes(args.platform)) {
    throw new Error(`--platform 只能 windows|linux: ${args.platform}`);
  }
  const r = await install(args.root, args);
  console.log(`[canvas] 完成。node=${r.node} entry=${r.entry}`);
  console.log(`[canvas] 验证: node packaging/canvas-check.mjs --root ${args.root} --smoke`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}
