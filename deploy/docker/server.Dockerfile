# syntax=docker/dockerfile:1

# Multi-stage: the runtime image carries no compiler, no sources and no dev
# dependencies. What ships is the smallest thing that can run.
FROM node:26-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable

# Only the manifests, so a change to source code does not invalidate the dependency
# layer — which is most of the build time. Every workspace manifest is needed even
# though most of them do not ship: a frozen-lockfile install refuses to proceed if the
# workspace does not match the lockfile.
FROM base AS deps
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY packages/crdt/package.json packages/crdt/
COPY packages/protocol/package.json packages/protocol/
COPY packages/sim/package.json packages/sim/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY bench/package.json bench/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

FROM deps AS build
WORKDIR /repo
COPY tsconfig.base.json tsconfig.json ./
COPY packages packages
COPY apps/server apps/server
RUN pnpm --filter @tandem/crdt --filter @tandem/protocol --filter @tandem/server run build

# `pnpm deploy` produces one self-contained directory: the server's build output plus a
# node_modules holding only its production dependencies, with the workspace packages
# copied in as real folders rather than symlinks pointing out of a store.
#
# Copying pnpm's own layout across instead is where this went wrong twice. Isolated
# node_modules give every workspace package its own tree of links, so the image needs
# each of them; one of them does not exist at all, because the CRDT package has no
# dependencies; and a missing one is a crash at startup that the build reports as a
# perfectly good success.
FROM build AS bundle
WORKDIR /repo
RUN pnpm --filter=@tandem/server --prod --legacy deploy /app \
 && rm -rf /app/src /app/drizzle.config.ts

FROM base AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=bundle /app /app

# Never root. A container that is compromised should not also be privileged, and
# `node` is a real unprivileged user the base image already provides.
USER node
EXPOSE 3001

# The health check asks the app, not the port: a process that is listening but cannot
# answer is exactly the state a restart is for.
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3001/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/main.js"]
