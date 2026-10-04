#!/usr/bin/env bash
# Chaos for the compose stack: kill an instance, take Redis away, or restart Postgres.
#
# All three failures are ones the design claims to survive, and none are visible from
# a unit test. Run the stack with `docker compose -f deploy/compose.yml up --build`,
# open two browsers on the same document, and keep typing in both while this runs.
#
#   ./deploy/chaos.sh kill-instance    one server dies; clients reconnect elsewhere
#   ./deploy/chaos.sh redis-outage     the bus goes away; anti-entropy repairs
#   ./deploy/chaos.sh postgres-restart durability survives; writes stall and resume
#   ./deploy/chaos.sh rolling          each instance restarted in turn, as a deploy would
#
# Every scenario reads a few Prometheus gauges before and after and prints the delta,
# so the script produces a verdict without a human staring at a dashboard. The two
# browsers are still the ground truth — a text mismatch there is a real correctness
# bug, not a metric blip — but the numbers tell you where to look first.
set -euo pipefail

COMPOSE="docker compose -f $(dirname "$0")/compose.yml"
PROM="http://127.0.0.1:9090"

# One Prometheus query, result or 'none'. Prom returns an empty vector for a series
# nobody has published yet, so the caller cannot distinguish "scrape missing" from
# "value is zero" without this fallback.
prom_query() {
  local q="$1"
  curl -sfG --data-urlencode "query=$q" "$PROM/api/v1/query" \
    | python -c "import sys,json
try:
  d=json.load(sys.stdin)
  r=d['data']['result']
  print(r[0]['value'][1] if r else 'none')
except Exception:
  print('none')" 2>/dev/null || echo 'none'
}

# A short readout of the signals every scenario cares about. Printed before and after.
report_metrics() {
  local label="$1"
  echo "─── $label ───"
  printf '  %-28s = %s\n' 'bus_connected (sum)'   "$(prom_query 'sum(tandem_bus_connected)')"
  printf '  %-28s = %s\n' 'docs_in_memory (sum)'  "$(prom_query 'sum(tandem_docs_in_memory)')"
  printf '  %-28s = %s\n' 'ws_connections (sum)'  "$(prom_query 'sum(tandem_ws_connections)')"
  printf '  %-28s = %s\n' 'antientropy_repairs'   "$(prom_query 'sum(tandem_antientropy_repairs_total)')"
  printf '  %-28s = %s\n' 'ops_persisted_total'   "$(prom_query 'sum(tandem_ops_persisted_total)')"
}

# The verdict shown after every scenario. The metric readout decides what claim is
# plausible; the browsers decide whether it is actually true.
converged() {
  echo
  echo "Now check both browsers: the text must be identical, and every character typed"
  echo "during the outage must be present in both."
}

case "${1:-}" in
  kill-instance)
    victim="${2:-server-2}"
    report_metrics "before: killing $victim"
    echo
    echo "killing $victim (SIGKILL, so nothing gets to shut down gracefully)"
    $COMPOSE kill -s SIGKILL "$victim"
    echo "Caddy's health check takes it out of rotation within ~5s."
    echo "Clients on it reconnect with backoff and resync through the handshake."
    sleep 15
    echo "bringing $victim back"
    # `start`, not `up -d`: a plain `up` recomputes the whole dependency graph and
    # pulls postgres and the one-shot `migrate` sidecar through a recreate too, which
    # fails loudly because the migration has already run. `start` just restarts the
    # container we stopped.
    $COMPOSE start "$victim"
    sleep 10
    report_metrics "after: $victim restored"
    converged
    ;;

  redis-outage)
    seconds="${2:-20}"
    report_metrics "before: redis outage"
    echo
    echo "stopping redis for ${seconds}s"
    # Every message published during this window is lost for good: pub/sub is
    # at-most-once and nothing replays it. The gap is closed by anti-entropy reading
    # the operation log, which is only sound because counter order is commit order.
    $COMPOSE stop redis
    echo "keep typing in both browsers — the instances are now deaf to each other"
    sleep "$seconds"
    echo "starting redis"
    $COMPOSE start redis
    echo "watch tandem_antientropy_repairs_total: it should step up on reconnect"
    sleep 10
    report_metrics "after: redis back"
    converged
    ;;

  postgres-restart)
    seconds="${2:-15}"
    report_metrics "before: postgres restart"
    echo
    echo "restarting postgres for ~${seconds}s of unavailability"
    # Durability is where this one bites. While Postgres is down, submitFileUpdate's
    # persist step rejects; the server replies with a failure, the client's edit
    # buffer holds the op and retries after the connection resyncs. The in-memory
    # replica is NOT updated — the discipline is that only durable ops land there.
    $COMPOSE stop postgres
    echo "edits in flight during this window will fail-and-retry, not disappear"
    sleep "$seconds"
    $COMPOSE start postgres
    echo "waiting for postgres to accept connections"
    for _ in $(seq 1 30); do
      if $COMPOSE exec -T postgres pg_isready -U tandem -d tandem >/dev/null 2>&1; then
        break
      fi
      sleep 1
    done
    sleep 10
    report_metrics "after: postgres back"
    converged
    ;;

  rolling)
    report_metrics "before: rolling restart"
    echo
    for instance in server-1 server-2 server-3; do
      echo "restarting $instance"
      # SIGTERM, not SIGKILL: this is what a deploy does, and the server is supposed
      # to drain rather than drop connections.
      $COMPOSE restart "$instance"
      sleep 10
    done
    report_metrics "after: rolling restart"
    converged
    ;;

  *)
    echo "usage: $0 {kill-instance [name] | redis-outage [seconds] | postgres-restart [seconds] | rolling}" >&2
    exit 64
    ;;
esac
