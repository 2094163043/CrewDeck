# CrewDeck Hub 容器镜像（默认非 root 运行，配合 docker-compose 仅绑定宿主机 127.0.0.1:18880）
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONUTF8=1 \
    HOME=/app/home \
    HUB_APP_ROOT=/app \
    HUB_HTTP_HOST=0.0.0.0 \
    HUB_HTTP_PORT=18880 \
    HUB_ACCESS_MODE=password \
    HUB_TIMEZONE=Asia/Shanghai

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      openssh-client \
      tini \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY app.py router.py /app/
COPY bin /app/bin
COPY modules /app/modules
COPY static /app/static
COPY scripts /app/scripts
COPY skills /app/skills
COPY deploy /app/deploy

RUN useradd --create-home --home-dir /app/home --uid 1000 --shell /bin/bash crewdeck \
    && mkdir -p /app/data /app/logs /app/workspaces/default /app/home \
    && chmod +x /app/bin/* /app/scripts/*.sh 2>/dev/null || true \
    && chown -R crewdeck:crewdeck /app

USER crewdeck
EXPOSE 18880

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:18880/api/health || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["python", "app.py"]
