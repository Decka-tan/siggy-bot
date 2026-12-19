# siggy-web: the invoice / keuangan pages at invoice.decka.my.id.
#
# Built by GitHub Actions (.github/workflows/deploy-siggy-web.yml) and shipped to the VPS
# over SSH. The VPS has 2GB RAM and `next build` needs ~1GB of heap, so never build there.

# ---------------------------------------------------------------- deps
FROM node:24.22.1-bookworm-slim AS deps
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

# --------------------------------------------------------------- build
FROM node:24.22.1-bookworm-slim AS builder
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NODE_OPTIONS="--max-old-space-size=1024"
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# ------------------------------------------------------------- runtime
FROM node:24.22.1-bookworm-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

# Deliberately the stock `node` user (uid 1000), NOT a fresh 1001: the bind-mounted
# data dir on the VPS belongs to `ubuntu`, which is uid 1000. A mismatched uid still
# looks fine on Docker Desktop (its Windows mounts are 777) and then silently
# fails to write on the real host.
COPY --from=builder /app/public ./public
COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static

# Mount point for the invoice/payment JSON the Discord bot shares with this app.
# MUST be bind-mounted to /opt/siggy-bot/discord-bot/data on the host, otherwise
# each side gets its own copy and the cross-process lock protects nothing.
RUN mkdir -p /app/discord-bot/data && chown -R node:node /app/discord-bot

USER node
EXPOSE 3000

CMD ["node", "server.js"]
