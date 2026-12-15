# Koly web + API. Build from the repository root:  docker build -t koly .
FROM node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS deps
WORKDIR /repo
COPY package.json package-lock.json ./
COPY packages/pay/package.json packages/pay/
COPY packages/skills/package.json packages/skills/
COPY packages/sdk/package.json packages/sdk/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund

FROM deps AS build
COPY tsconfig.base.json ./
COPY packages packages
COPY apps/web apps/web
COPY docs/research docs/research
# Pages are rendered at build time, so the public address must be known here.
ARG KOLY_PUBLIC_URL=https://kolyagent.com
# Reown (WalletConnect) project id for phone wallets and QR codes. It is public: it ships in the browser bundle.
# Empty: only wallets installed in the browser are offered.
ARG NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID=""
ENV NEXT_TELEMETRY_DISABLED=1 KOLY_PUBLIC_URL=$KOLY_PUBLIC_URL NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID=$NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID
RUN mkdir -p apps/web/public && npm run build -w @kolyagent/web

FROM node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS run
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    KOLY_DATA_DIR=/data
RUN groupadd --system koly && useradd --system --gid koly --no-create-home koly \
    && mkdir -p /data && chown koly:koly /data
COPY --from=build --chown=koly:koly /repo/apps/web/.next/standalone ./
COPY --from=build --chown=koly:koly /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=build --chown=koly:koly /repo/apps/web/public ./apps/web/public
COPY --from=build --chown=koly:koly /repo/docs/research ./docs/research
USER koly
# Payment and refund records (append-only JSONL). Keep this volume: it is what stops a payment being used twice.
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/v1/catalog').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/web/server.js"]
