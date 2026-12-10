# syntax=docker/dockerfile:1.7
#
# One Dockerfile, three runtime images:
#   --target api      Express API and the ingestion worker (same image, different command)
#   --target web      Next.js standalone server
#   --target ollama   CPU-only runtime for the optional local model
#
# The local models (embeddings, reranker, OCR language data) are downloaded while the image
# is built, so a running container never needs the internet to search documents.

ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 \
    npm_config_update_notifier=false \
    npm_config_fund=false \
    npm_config_audit=false

# ---------------------------------------------------------------------------------------------
# Manifests only, so dependency layers are cached until a package.json or the lockfile changes.
FROM base AS manifests
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/

# All dependencies (dev included) for building. Install scripts are skipped on purpose: every
# native package used here ships prebuilt binaries (onnxruntime-node, sharp, @napi-rs/canvas,
# esbuild), and onnxruntime's postinstall only downloads optional CUDA libraries.
FROM manifests AS deps
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts

# Production dependencies of the API only, without the GPU and foreign-platform binaries of
# onnxruntime (about 500 MB that a CPU container never loads).
FROM manifests AS api-deps
ARG TARGETARCH
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --ignore-scripts --workspace @docschat/api \
 && ort=node_modules/onnxruntime-node/bin/napi-v6 \
 && keep=$([ "$TARGETARCH" = "arm64" ] && echo arm64 || echo x64) \
 && rm -rf "$ort/darwin" "$ort/win32" \
 && find "$ort/linux" -mindepth 1 -maxdepth 1 ! -name "$keep" -exec rm -rf {} + \
 && rm -f "$ort/linux/$keep"/libonnxruntime_providers_cuda.so "$ort/linux/$keep"/libonnxruntime_providers_tensorrt.so

# ---------------------------------------------------------------------------------------------
FROM deps AS api-build
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN npm run build -w @docschat/api

# Embedding model, reranker and OCR language data. The cache mount keeps downloads between
# builds, so editing source code does not download the models again.
FROM api-build AS models
RUN --mount=type=cache,target=/models-cache \
    export MODEL_CACHE_DIR=/models-cache ALLOW_REMOTE_MODELS=true \
 && node apps/api/dist/ml/prefetch.js \
 && node --input-type=module -e "const { prefetchOcrData } = await import('/app/apps/api/dist/ingest/ocr.js'); await prefetchOcrData(); process.exit(0);" \
 && mkdir -p /app/.models \
 && cp -a /models-cache/. /app/.models/

# ---------------------------------------------------------------------------------------------
FROM base AS api
ENV NODE_ENV=production \
    DEPLOYMENT=docker \
    PORT=4000 \
    MODEL_CACHE_DIR=/app/.models \
    DATA_DIR=/data
COPY --from=api-deps /app ./
COPY packages/shared packages/shared
COPY --from=api-build /app/apps/api/dist apps/api/dist
COPY --from=models --chown=node:node /app/.models .models
RUN mkdir -p /data && chown node:node /data
USER node
WORKDIR /app/apps/api
EXPOSE 4000
CMD ["node", "dist/index.js"]

# ---------------------------------------------------------------------------------------------
# Next.js bakes rewrite destinations in at build time, so the API address is a build argument.
FROM deps AS web-build
ARG API_INTERNAL_URL=http://api:4000
ENV API_INTERNAL_URL=${API_INTERNAL_URL} \
    NEXT_OUTPUT=standalone
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN mkdir -p apps/web/public && npm run build -w @docschat/web

FROM base AS web
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0
COPY --from=web-build --chown=node:node /app/apps/web/.next/standalone ./
COPY --from=web-build --chown=node:node /app/apps/web/.next/static apps/web/.next/static
COPY --from=web-build --chown=node:node /app/apps/web/public apps/web/public
USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]

# ---------------------------------------------------------------------------------------------
# Local model runtime: Ollama, CPU only. The official image is 8.6 GB because it ships GPU
# libraries; this keeps the ~85 MB a CPU needs. Same API and model library. The model itself is
# downloaded later, from the app's Settings screen, into a volume.
FROM debian:bookworm-slim AS ollama
ARG OLLAMA_VERSION=0.40.21
ARG TARGETARCH
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl zstd \
 && curl -fsSL "https://github.com/ollama/ollama/releases/download/v${OLLAMA_VERSION}/ollama-linux-${TARGETARCH:-amd64}.tar.zst" \
    | zstd -dc \
    | tar -x -C /usr --exclude='lib/ollama/cuda_*' --exclude='lib/ollama/vulkan*' --exclude='lib/ollama/mlx*' --exclude='lib/ollama/rocm*' \
 && apt-get purge -y curl zstd \
 && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*
ENV OLLAMA_HOST=0.0.0.0:11434 \
    OLLAMA_KEEP_ALIVE=30m
EXPOSE 11434
VOLUME /root/.ollama
ENTRYPOINT ["/usr/bin/ollama"]
CMD ["serve"]
