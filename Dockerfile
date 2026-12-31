FROM python:3.11-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg curl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY shell/requirements.txt /tmp/req.txt
RUN pip install --no-cache-dir -r /tmp/req.txt
COPY . /app
RUN rm -rf /app/upstream /app/data/* /app/dist /app/vendor /app/runtime \
    && mkdir -p /app/data /app/logs
# 专业画布：内嵌官方 Node v22.24.0（SHA-256 校验）+ vendor/infinite-canvas
# （@basketikun/infinite-canvas@1.0.0 锁定，MIT 保留 LICENSE/出处）。
# 画布服务由 shell 拉起、只绑容器内 127.0.0.1，端口不对外暴露（见 compose）。
# 构建需能访问 nodejs.org 与 npm registry；装不上则构建失败，不静默降级出包。
RUN python packaging/install_canvas.py --root /app --platform linux \
    && python packaging/canvas_check.py --root /app
ENV HOST=0.0.0.0 PORT=18610
# 只暴露工作台/API 端口；画布内部端口（默认 17371）绝不 EXPOSE/映射
EXPOSE 18610
VOLUME ["/app/data"]
HEALTHCHECK --interval=30s --timeout=5s CMD curl -f http://127.0.0.1:18610/api/health || exit 1
CMD ["python","launcher/launcher.py","--no-browser"]
