#!/usr/bin/env node
/**
 * 忘记通用管理密码时在本机重置：node launcher/reset-password.mjs
 * 只改 data/auth.json（PBKDF2-HMAC-SHA256 200000 轮，与后端 auth 同口径）
 * 并清 data/auth-sessions.json，不影响管理密钥与 API 调用。
 * 数据目录默认 <包根>/data，MUSE2API_HOME 可覆盖。
 */
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = process.env.MUSE2API_HOME
  ? resolve(process.env.MUSE2API_HOME)
  : join(ROOT, "data");

const rl = createInterface({ input: process.stdin, output: process.stdout });
const lineQueue = [];
const waiters = [];
rl.on("line", (line) => {
  if (waiters.length) waiters.shift()(line);
  else lineQueue.push(line);
});
function askHidden(prompt) {
  if (process.stdin.isTTY) {
    // 终端下掩码输入（不回显）
    return new Promise((res) => {
      process.stdout.write(prompt);
      process.stdin.setRawMode(true);
      let buf = "";
      const onData = (chunk) => {
        for (const ch of chunk.toString()) {
          if (ch === "\r" || ch === "\n") {
            process.stdin.setRawMode(false);
            process.stdin.off("data", onData);
            process.stdout.write("\n");
            res(buf);
            return;
          }
          if (ch === "\u0003") process.exit(130);
          if (ch === "\u007f") buf = buf.slice(0, -1);
          else buf += ch;
        }
      };
      process.stdin.on("data", onData);
    });
  }
  process.stdout.write(prompt);
  if (lineQueue.length) return Promise.resolve(lineQueue.shift());
  return new Promise((res) => waiters.push(res));
}

const pw = await askHidden("设置新的管理密码（自己定）: ");
if (!pw) {
  console.error("密码不能为空");
  process.exit(1);
}
const again = await askHidden("再输入一次确认: ");
if (pw !== again) {
  console.error("两次输入不一致");
  process.exit(1);
}
mkdirSync(dataDir, { recursive: true });
const salt = randomBytes(16).toString("hex");
const hash = pbkdf2Sync(pw, Buffer.from(salt, "hex"), 200_000, 32, "sha256").toString("hex");
writeFileSync(
  join(dataDir, "auth.json"),
  JSON.stringify({ salt, hash, created_at: Math.floor(Date.now() / 1000) }),
  { mode: 0o600 },
);
writeFileSync(join(dataDir, "auth-sessions.json"), "{}", { mode: 0o600 });
rl.close();
console.log("管理密码已重置，旧登录会话已失效，请用新密码登录工作台。");
