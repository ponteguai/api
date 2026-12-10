# syntax=docker/dockerfile:1.7
# Multi-stage build: dependencies and compilation never reach the runtime image, which only carries production
# dependencies, the compiled code and a non-root user.
ARG NODE_VERSION=22
ARG PNPM_VERSION=12.5.1

FROM node:${NODE_VERSION}-alpine AS base
ARG PNPM_VERSION
ENV PNPM_HOME=/pnpm
ENV PATH=${PNPM_HOME}:${PATH}
RUN npm install --global --no-fund --no-audit pnpm@${PNPM_VERSION}
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./

FROM base AS build
# Also a deployable target on its own (`docker build --target build`): it keeps the dev dependencies (tsx) and the
# TypeScript sources, so one-off jobs can run `pnpm db:migrate`, `pnpm run doctor` and `pnpm kek:rewrap` (infra compose
# `migrate` / `tools` services). The runtime image can run the compiled equivalents (no pnpm, no tsx):
#   node dist/shared/infrastructure/persistence/migrate.js | node dist/cli/doctor.js | node dist/cli/kek-rewrap.js
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
# Supabase's CA (public): Node does not trust it by default, and the database URLs use sslmode=require (verified)
COPY certs ./certs
ENV NODE_EXTRA_CA_CERTS=/app/certs/supabase-ca.crt
RUN pnpm build

FROM base AS prod-deps
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile --prod

FROM node:${NODE_VERSION}-alpine AS runtime
RUN apk add --no-cache tini
ENV NODE_ENV=production
ENV PORT=3001
WORKDIR /app
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node certs ./certs
COPY --chown=node:node package.json ./
ENV NODE_EXTRA_CA_CERTS=/app/certs/supabase-ca.crt
USER node
EXPOSE 3001
# Liveness only (the process answers); readiness (/health/ready) is for the orchestrator's traffic routing.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/health/live').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/main.js"]
