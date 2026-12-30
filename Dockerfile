# Imagem do ERP para a nuvem (Railway). O uso no PC não depende deste arquivo.
FROM node:24-slim AS client
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY index.html vite.config.ts tsconfig.json app.config.json ./
COPY scripts/postbuild.mjs scripts/
COPY src src
RUN npm run build

FROM python:3.13-slim
WORKDIR /app
ENV PYTHONUNBUFFERED=1 PYTHONUTF8=1 PYTHONDONTWRITEBYTECODE=1 \
    TZ=America/Sao_Paulo APP_HOST=0.0.0.0 APP_DB=/data/app.db
COPY backend/requirements.txt backend/
RUN pip install --no-cache-dir -r backend/requirements.txt
COPY run.py app.config.json ./
COPY backend/app backend/app
COPY --from=client /build/dist/client dist/client
CMD ["python", "run.py", "--no-build", "--no-stop"]
