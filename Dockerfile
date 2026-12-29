FROM python:3.11-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends chromium ffmpeg fonts-wqy-zenhei git curl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY shell/requirements.txt /tmp/req.txt
RUN pip install --no-cache-dir -r /tmp/req.txt
COPY . /app
RUN rm -rf /app/upstream /app/data/* /app/dist && mkdir -p /app/data /app/logs
ENV HOST=0.0.0.0 PORT=18610
EXPOSE 18610
VOLUME ["/app/data"]
HEALTHCHECK --interval=30s --timeout=5s CMD curl -f http://127.0.0.1:18610/api/health || exit 1
CMD ["python","launcher/launcher.py","--no-browser"]
