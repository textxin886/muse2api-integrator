/**
 * 协议内核 TS 移植入口（任务 C）。
 * 全量替代 Python 后端目标，不做长期双后端共存。
 * 纯逻辑 + 可注入 transport；真实 Noise/WS/SOCKS5 编排见 README。
 */
export * from "./types.js";
export * from "./errors.js";
export * from "./transport.js";
export * from "./wire.js";
export * from "./sse.js";
export * from "./media.js";
export * from "./scheduler.js";
export * from "./openai.js";
