/**
 * 入口：node dist/src/server.js（或 npm run dev 用 tsx 直跑本文件）。
 * 监听口径同 config.ts：默认 127.0.0.1:18610，宝塔 Node 项目守护拉起。
 * SIGTERM/SIGINT 干净退出（守护重启不留孤儿连接）。
 */
import { buildApp } from "./app.js";
import { superviseCanvas } from "./canvas-supervisor.js";
import { resolveConfig } from "./config.js";

async function main(): Promise<void> {
  const config = resolveConfig();
  const app = await buildApp({ logger: true });
  const stopCanvas = superviseCanvas(config, (m) => app.log.info(m));
  const shutdown = (signal: string): void => {
    stopCanvas();
    app.log.info(`收到 ${signal}，正在关闭…`);
    void app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
  await app.listen({ host: config.host, port: config.port });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
