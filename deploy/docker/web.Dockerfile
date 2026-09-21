# syntax=docker/dockerfile:1

# The client is static files. It is built here and served by Caddy, so the runtime
# image is a directory of assets and nothing else.
FROM node:24-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable

FROM base AS build
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY packages/crdt/package.json packages/crdt/
COPY packages/protocol/package.json packages/protocol/
COPY packages/sim/package.json packages/sim/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY bench/package.json bench/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

COPY tsconfig.base.json tsconfig.json ./
COPY packages packages
COPY apps/web apps/web
RUN pnpm --filter @tandem/crdt --filter @tandem/protocol run build \
 && pnpm --filter @tandem/web run build

FROM caddy:2-alpine AS runtime
COPY --from=build /repo/apps/web/dist /srv
