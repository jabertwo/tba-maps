# Frontend-Bibliotheken (Versionen in package.json, aktualisiert von Dependabot)
FROM node:24-alpine AS assets
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app

COPY app/requirements.txt .
RUN pip install -r requirements.txt

# Leaflet wird ins Image gebündelt, damit zur Laufzeit kein fremdes CDN nötig ist
COPY --from=assets /build/node_modules/leaflet/dist/leaflet.js /build/node_modules/leaflet/dist/leaflet.css \
     /app/static/vendor/leaflet/

COPY app/ /app/

RUN useradd --system --uid 10001 --no-create-home app \
 && chmod -R a+rX /app \
 && mkdir -p /data/photos \
 && chown -R app:app /data

USER app
VOLUME ["/data"]
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=4)"

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers", "--forwarded-allow-ips", "*"]
