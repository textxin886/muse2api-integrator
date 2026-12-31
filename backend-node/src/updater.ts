/** GitHub 热更新：查 main/Release、服务器 git 拉取构建重启、exe 下载替换。
 * 保留 .env/data/vendor（git 不跟踪）；失败回滚到更新前 commit 并如实报错。 */
import { execFile, spawn } from "node:child_process";
import { createWriteStream, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";

export const REPO = "textxin886/muse2api-integrator";
export const REPO_URL = `https://github.com/${REPO}`;

async function fetchRetry(url: string, tries = 3): Promise<Response> {
  let err: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "beichen-workbench" },
        signal: AbortSignal.timeout(15000),
        redirect: "follow",
      });
      if (r.ok) return r;
      err = new Error(`GitHub 返回 ${r.status}`);
    } catch (e) { err = e; }
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
  throw new Error(`连不上 GitHub（重试 ${tries} 次）：${(err as Error)?.message ?? err}`);
}

function run(cmd: string, args: string[], cwd: string, timeout = 300000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout, maxBuffer: 8 * 1024 * 1024 }, (e, out, errOut) => {
      if (e) reject(new Error(`${cmd} ${args.join(" ")} 失败：${String(errOut || e.message).slice(-600)}`));
      else resolve(String(out));
    });
  });
}

export const DEPLOY_STAMP = ".beichen-commit";

/** archive 同步不更新服务器 .git，部署戳（短 hash）才是实际部署版本，优先于 git。 */
export function deployStampHead(root: string): string {
  try {
    const stamp = readFileSync(join(root, DEPLOY_STAMP), "utf-8").trim().toLowerCase();
    return /^[0-9a-f]{7,40}$/.test(stamp) ? stamp : "";
  } catch { return ""; }
}

export async function localHead(root: string): Promise<string> {
  const stamp = deployStampHead(root);
  if (stamp) return stamp;
  if (!existsSync(join(root, ".git"))) return "";
  try { return (await run("git", ["rev-parse", "HEAD"], root, 15000)).trim(); } catch { return ""; }
}

/** 短 hash 部署戳与远程全 hash 前缀对齐即同一 commit。 */
export function sameCommit(a: string, b: string): boolean {
  const [x, y] = [a.trim().toLowerCase(), b.trim().toLowerCase()];
  return !!x && !!y && (x.startsWith(y) || y.startsWith(x));
}

/** 版本判断口径：本地 commit 与 GitHub main 对齐（相同或本地领先）即最新，
 * 不因 Release tag 高于本地 VERSION 误报；无 commit 信息才比版本号。 */
export function decideHasUpdate(o: {
  current: string; latest: string; head: string; remoteHead: string;
  behindBy?: number | null;
}): boolean {
  if (o.head && o.remoteHead) {
    if (sameCommit(o.head, o.remoteHead)) return false;
    if (o.behindBy !== null && o.behindBy !== undefined) return o.behindBy > 0;
    return true;
  }
  const vt = (v: string) => v.split(".").slice(0, 3).map((x) => (/^\d+$/.test(x) ? Number(x) : 0));
  const [a, b] = [vt(o.latest), vt(o.current)];
  return !!o.latest && a.some((x, i) => x > b[i] && a.slice(0, i).every((y, k) => y === b[k]));
}

export async function checkUpdate(root: string) {
  let current = "";
  try { current = readFileSync(join(root, "VERSION"), "utf-8").trim(); } catch { /* 无 */ }
  if (!current) {
    try { current = String(JSON.parse(readFileSync(join(root, "package.json"), "utf-8"))?.version ?? ""); } catch { /* 无 */ }
  }
  const head = await localHead(root);
  const [commitR, releaseR] = await Promise.allSettled([
    fetchRetry(`https://api.github.com/repos/${REPO}/commits/main`).then((r) => r.json()),
    fetchRetry(`https://api.github.com/repos/${REPO}/releases/latest`).then((r) => r.json()),
  ]);
  if (commitR.status === "rejected" && releaseR.status === "rejected")
    throw commitR.reason;
  const remoteHead = commitR.status === "fulfilled" ? String((commitR.value as any)?.sha ?? "") : "";
  const rel: any = releaseR.status === "fulfilled" ? releaseR.value : {};
  const latest = String(rel?.tag_name ?? "").replace(/^v/, "");
  let behindBy: number | null = null;
  if (head && remoteHead && !sameCommit(head, remoteHead)) {
    try {
      const cmp: any = await (await fetchRetry(
        `https://api.github.com/repos/${REPO}/compare/${remoteHead}...${head}`,
      )).json();
      // compare 远程...本地：behind_by>0 表示本地落后远程
      if (typeof cmp?.behind_by === "number") behindBy = cmp.behind_by;
    } catch { /* 查不到按有更新处理 */ }
  }
  const hasUpdate = decideHasUpdate({ current, latest, head, remoteHead, behindBy });
  const newerCommit = hasUpdate && !!head && !!remoteHead && !sameCommit(head, remoteHead);
  return {
    ok: true, current, latest: hasUpdate ? (latest || current) : current,
    has_update: hasUpdate,
    head: head.slice(0, 7), remote_head: remoteHead.slice(0, 7),
    url: rel?.html_url || REPO_URL,
    notes: String(rel?.body ?? (newerCommit ? "GitHub main 有新提交，可一键热更新" : "")),
    published_at: rel?.published_at ?? null,
    mode: existsSync(join(root, ".git")) ? "git" : "release",
  };
}

export async function applyUpdate(root: string): Promise<{ ok: true; message: string }> {
  if (existsSync(join(root, ".git"))) {
    const prev = await localHead(root);
    const prevStamp = deployStampHead(root);
    let pulled = false;
    let lastErr: unknown;
    for (let i = 0; i < 3 && !pulled; i++) {
      try {
        await run("git", ["-c", "http.version=HTTP/1.1", "pull", "--ff-only"], root, 180000);
        pulled = true;
      } catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 2000 * (i + 1))); }
    }
    if (!pulled) throw new Error(`拉取失败（重试 3 次，代码未动）：${(lastErr as Error).message}`);
    try {
      const npm = process.platform === "win32" ? "npm.cmd" : "npm";
      await run(npm, ["--prefix", "backend-node", "ci", "--silent"], root);
      await run(npm, ["--prefix", "backend-node", "run", "build"], root);
    } catch (e) {
      if (prev) {
        await run("git", ["reset", "--hard", prev], root, 60000).catch(() => "");
        // 回滚后部署戳恢复更新前口径（无戳则删，避免指向已回滚的新版）
        try {
          if (prevStamp) writeFileSync(join(root, DEPLOY_STAMP), `${prevStamp}\n`);
          else rmSync(join(root, DEPLOY_STAMP), { force: true });
        } catch { /* 戳恢复失败不掩盖构建错误 */ }
        const npm = process.platform === "win32" ? "npm.cmd" : "npm";
        await run(npm, ["--prefix", "backend-node", "run", "build"], root).catch(() => "");
      }
      throw new Error(`构建失败已回滚到更新前版本：${(e as Error).message}`);
    }
    // 热更新成功后写部署戳，后续检查以戳为准，不受 .git 状态影响
    try {
      const head = (await run("git", ["rev-parse", "--short", "HEAD"], root, 15000)).trim();
      if (/^[0-9a-f]{7,40}$/i.test(head)) writeFileSync(join(root, DEPLOY_STAMP), `${head}\n`);
    } catch { /* 写戳失败仍可回退 git HEAD 判断 */ }
    scheduleRestart(root);
    return { ok: true, message: "更新完成，服务重启中，约 10 秒后刷新页面" };
  }
  // exe/绿色包：下载 Release 里的 exe 资产为 .exe.new，重启时 launcher 换上
  const rel: any = await (await fetchRetry(`https://api.github.com/repos/${REPO}/releases/latest`)).json();
  const asset = (rel?.assets ?? []).find((x: any) => /\.exe$/i.test(x?.name ?? ""));
  if (!asset?.browser_download_url) throw new Error("最新 Release 里没有 exe 资产，无法自动更新");
  const dst = join(root, `${asset.name}.new`);
  const r = await fetchRetry(asset.browser_download_url);
  if (!r.body) throw new Error("下载更新包失败：响应为空");
  await pipeline(Readable.fromWeb(r.body as any), createWriteStream(dst));
  scheduleRestart(root);
  return { ok: true, message: `新版 ${asset.name} 已下载，重启后自动换上` };
}

function scheduleRestart(root: string) {
  // 宝塔面板形态：用面板脚本重启；否则退出码 75 由 launcher 拉起新版
  const panelScript = "/www/server/nodejs/vhost/scripts/muse2api.sh";
  setTimeout(() => {
    if (existsSync(panelScript)) {
      const child = spawn("bash", ["-c",
        `sleep 2; P=$(cat /www/server/nodejs/vhost/pids/muse2api.pid 2>/dev/null); ` +
        `[ -n "$P" ] && kill $P 2>/dev/null; sleep 4; ` +
        `su -s /bin/bash www -c "bash ${panelScript}"`],
        { detached: true, stdio: "ignore" });
      child.unref();
    } else {
      process.exit(75);
    }
  }, 800);
  void root;
}
