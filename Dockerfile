FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg curl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY backend-node/package.json backend-node/package-lock.json /app/backend-node/
RUN cd /app/backend-node && npm ci --no-audit --no-fund
COPY . /app
RUN cd /app/backend-node && npm run build && npm prune --omit=dev \
    && rm -rf /app/upstream /app/data/* /app/dist /app/vendor /app/runtime \
    && mkdir -p /app/data /app/logs
# 专业画布：vendor/infinite-canvas 现装（@basketikun/infinite-canvas@1.0.0
# 锁定，MIT 保留 LICENSE/出处），用镜像自带 Node>=22，不再内嵌第二份运行时。
# 画布由 launcher 守护拉起、只绑容器内 127.0.0.1，端口不对外暴露（见 compose）。
# 构建需能访问 npm registry；装不上则构建失败，不静默降级出包。
RUN node packaging/install-canvas.mjs --root /app --platform linux --system-node \
    && node packaging/canvas-check.mjs --root /app
ENV MUSE2API_HOST=0.0.0.0 MUSE2API_PORT=18610
# 只暴露工作台/API 端口；画布内部端口（17372）绝不 EXPOSE/映射
EXPOSE 18610
VOLUME ["/app/data"]
HEALTHCHECK --interval=30s --timeout=5s CMD curl -f http://127.0.0.1:18610/api/health || exit 1
CMD ["node", "launcher/launcher.mjs", "--no-browser"]
