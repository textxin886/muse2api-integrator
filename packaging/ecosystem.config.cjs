// PM2 双进程守护（备选形态，见 docs/DEPLOY-NODE.md §3）。
// 主形态是宝塔 Node 项目单项目：工程根 npm run start，launcher
// 同时守护 Fastify 与画布子进程。用本文件时不要再同时跑 launcher，
// 避免两个画布实例共用 data/canvas-pro 撞单进程锁。
// 用法（项目根目录）: pm2 start packaging/ecosystem.config.cjs && pm2 save
// 敏感值不写本文件：管理密钥走项目根 .env 或宝塔环境变量。
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const dataDir = process.env.MUSE2API_HOME
  ? path.resolve(process.env.MUSE2API_HOME)
  : path.join(root, "data");

module.exports = {
  apps: [
    {
      name: "muse2api",
      script: path.join(root, "backend-node", "dist", "src", "server.js"),
      cwd: root,
      instances: 1,
      autorestart: true,
      max_restarts: 20,
      restart_delay: 2000,
      kill_timeout: 10000,
      env: {
        NODE_ENV: "production",
        MUSE2API_HOST: "127.0.0.1",
        MUSE2API_PORT: "18610",
        CANVAS_PRO_INTERNAL_PORT: "17372",
        TZ: "Asia/Shanghai",
      },
      out_file: path.join(root, "logs", "muse2api.out.log"),
      error_file: path.join(root, "logs", "muse2api.err.log"),
      merge_logs: true,
      time: true,
    },
    {
      name: "infinite-canvas",
      // @basketikun/infinite-canvas@1.0.0（MIT）vendor 现装入口，
      // 只绑回环 17372，永不对外（部署后 ss 核对绑定地址）。
      script: path.join(
        root,
        "vendor",
        "infinite-canvas",
        "node_modules",
        "@basketikun",
        "infinite-canvas",
        "dist",
        "index.js",
      ),
      args: [
        "serve",
        "--data-dir",
        path.join(dataDir, "canvas-pro"),
        "--port",
        "17372",
      ],
      cwd: path.join(root, "vendor", "infinite-canvas"),
      instances: 1,
      autorestart: true,
      max_restarts: 20,
      restart_delay: 2000,
      kill_timeout: 10000,
      env: {
        NODE_ENV: "production",
        NO_COLOR: "1",
        TZ: "Asia/Shanghai",
      },
      out_file: path.join(root, "logs", "infinite-canvas.out.log"),
      error_file: path.join(root, "logs", "infinite-canvas.err.log"),
      merge_logs: true,
      time: true,
    },
  ],
};
