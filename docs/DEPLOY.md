# Deployment

Everything in `deploy/` is a real production stack, not a demo. The compose
file boots three server instances behind Caddy, plus Postgres, Redis,
Prometheus, and Grafana; a fresh VPS with Docker installed can bring up the
whole thing with one command. This document is the step-by-step.

## What you get

- **Caddy** on ports 80 / 443 — TLS from Let's Encrypt when `TANDEM_DOMAIN`
  is a real hostname; plain HTTP when it's `:80` (the default, for local
  testing).
- **Three `server` instances**, load-balanced by Caddy and connected to a
  shared **Redis** for cross-instance fan-out. Killing any one instance is a
  test of the cluster bus — the other two absorb the load.
- **Postgres** on an unpublished port (Caddy is the only ingress). A named
  volume holds the data across `docker compose down`.
- **Prometheus** scraping every instance, **Grafana** with a dashboard
  provisioned from `deploy/grafana/dashboards/`. Both bind to `127.0.0.1`
  only — dev tools, not internet-facing.
- A **`migrate` sidecar** that runs the database migrations once, before
  any server starts. Every instance boots with `MIGRATE_ON_START=false` so
  three servers do not race the same schema.

## Prerequisites

| Piece                           | Notes                                                                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| A VPS                           | 2 vCPU / 4 GB RAM is enough for a small deployment. Hetzner CX22, Digital Ocean 4 GB, Fly.io Machine, or a Raspberry Pi 5 all work.        |
| Docker Engine 24+               | `docker compose` v2 built in. Rootless works too.                                                                                          |
| A domain (optional)             | For TLS. Point an `A` record at the VPS's public IP. Without one, Caddy serves plain HTTP on the IP and browsers pin sessions to insecure. |
| An Anthropic API key (optional) | Only if the workspace Agent panel should chat with Claude. Without it the panel stays in preview mode; nothing else breaks.                |

## First deploy

```bash
# On the VPS:
git clone https://github.com/your-fork/tandem.git
cd tandem/deploy
```

Set the secrets. The compose file reads them from the shell — never write a
real key into a checked-in file.

```bash
export TANDEM_DOMAIN=tandem.example.com          # or :80 for plain HTTP
export TANDEM_ORIGIN=https://tandem.example.com  # what the browser sees
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export GRAFANA_PASSWORD="$(openssl rand -hex 16)"
export ANTHROPIC_API_KEY=sk-ant-...              # optional
```

Bring the stack up. First build takes a few minutes; the Node image caches
across rebuilds.

```bash
docker compose up -d --build
```

Verify:

```bash
docker compose ps          # every service "Up"
curl -sk https://tandem.example.com/healthz
# {"status":"ok","protocolVersion":1,"instanceId":"…"}
```

Grafana lives at `http://127.0.0.1:3000` — open an SSH tunnel from your
laptop to see it: `ssh -L 3000:127.0.0.1:3000 root@tandem.example.com`.

## Making the secrets persist across reboots

The exported variables live only in the current shell. Persist them by
writing a `deploy/.env` next to `compose.yml` — it is git-ignored, docker
compose reads it automatically, and `sudo systemctl restart docker` will
carry it into every container:

```bash
cat > deploy/.env <<EOF
TANDEM_DOMAIN=tandem.example.com
TANDEM_ORIGIN=https://tandem.example.com
POSTGRES_PASSWORD=$(openssl rand -hex 24)
GRAFANA_PASSWORD=$(openssl rand -hex 16)
ANTHROPIC_API_KEY=sk-ant-...
EOF
chmod 600 deploy/.env
```

For a more disciplined deploy — a real ops story — use the orchestrator's
secret store instead (Docker secrets, Fly secrets, Railway env, or a
`docker-compose.override.yml` on the host that mounts a secrets tmpfs).

## Updating

The server watches its own signals and drains gracefully, so a rolling
update is one command per instance:

```bash
git pull
docker compose build server-1 server-2 server-3
docker compose up -d --no-deps server-1
# wait 20 s for the socket drain and health checks to catch up, then:
docker compose up -d --no-deps server-2
docker compose up -d --no-deps server-3
```

If the update includes a schema change, run the migration once first:

```bash
docker compose run --rm migrate
docker compose up -d --no-deps server-1 server-2 server-3
```

## Observability

- `GET /healthz` on any instance answers 200 with `{status, protocolVersion,
instanceId}`. Caddy uses this as the load-balancer health check.
- `GET /metrics` is Prometheus text format on port 3001, unpublished. The
  Prometheus service scrapes it every 15 s. Never expose this port to the
  internet — it isn't secret, but it maps the system.
- The Grafana dashboard shows request rate, WebSocket connections, room
  count per instance, anti-entropy repair counter, and login-throttle hits.

## Chaos drills

`deploy/chaos.sh` scripts three cluster-failure scenarios (server kill,
Redis restart, Postgres restart). Run them against a **staging** stack
first; production data is fine but nobody wants to watch a real user's
session drop while you're testing the resiliency story.

## Rolling back

Every container image is tagged with the git SHA at build time
(`server:$(git rev-parse --short HEAD)`). To roll back:

```bash
git checkout <previous-sha>
docker compose up -d --no-deps --build server-1 server-2 server-3
```

The database is a different story: undoing a migration is manual. Migrations
are additive by convention and reviewed on that basis, so the rollback path
for schema is "roll forward with a corrective migration."

## What is not in the box

- **Automated backups** — the Postgres volume needs a snapshot job. `docker
compose exec postgres pg_dump …` piped to S3-compatible storage is the
  usual shape; see `docs/adr/0018-backup-strategy.md` (planned).
- **Automatic Caddy config reload** — if you change `deploy/caddy/Caddyfile`
  live, `docker compose kill -s USR1 caddy` reloads without restarting.
- **Rate limits at the edge** — Caddy has a plugin for it; the app-level
  login throttle covers auth, but a bandwidth cap on `/ws` is a follow-up.
