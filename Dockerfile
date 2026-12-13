FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app

COPY app/requirements.txt .
RUN pip install -r requirements.txt

# Leaflet wird ins Image gebündelt, damit zur Laufzeit kein fremdes CDN nötig ist
ADD --checksum=sha256:db49d009c841f5ca34a888c96511ae936fd9f5533e90d8b2c4d57596f4e5641a \
    https://unpkg.com/leaflet@1.9.4/dist/leaflet.js /app/static/vendor/leaflet/leaflet.js
ADD --checksum=sha256:a7837102824184820dfa198d1ebcd109ff6d0ff9a2672a074b9a1b4d147d04c6 \
    https://unpkg.com/leaflet@1.9.4/dist/leaflet.css /app/static/vendor/leaflet/leaflet.css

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
