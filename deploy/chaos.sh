#!/usr/bin/env bash
# Chaos for the compose stack: kill an instance, or take Redis away.
#
# Both failures are ones the design claims to survive, and neither is visible from a
# unit test. Run the stack with `docker compose -f deploy/compose.yml up --build`,
# open two browsers on the same document, and keep typing in both while this runs.
#
#   ./deploy/chaos.sh kill-instance   one server dies; clients reconnect elsewhere
#   ./deploy/chaos.sh redis-outage    the bus goes away; anti-entropy repairs
#   ./deploy/chaos.sh rolling         each instance restarted in turn, as a deploy would
set -euo pipefail

COMPOSE="docker compose -f $(dirname "$0")/compose.yml"

converged() {
  echo
  echo "Now check both browsers: the text must be identical, and every character typed"
  echo "during the outage must be present in both."
}

case "${1:-}" in
  kill-instance)
    victim="${2:-server-2}"
    echo "killing $victim (SIGKILL, so nothing gets to shut down gracefully)"
    $COMPOSE kill -s SIGKILL "$victim"
    echo "Caddy's health check takes it out of rotation within ~5s."
    echo "Clients on it reconnect with backoff and resync through the handshake."
    sleep 15
    echo "bringing $victim back"
    $COMPOSE up -d "$victim"
    converged
    ;;

  redis-outage)
    seconds="${2:-20}"
    echo "stopping redis for ${seconds}s"
    # Every message published during this window is lost for good: pub/sub is
    # at-most-once and nothing replays it. The gap is closed by anti-entropy reading
    # the operation log, which is only sound because counter order is commit order.
    $COMPOSE stop redis
    echo "keep typing in both browsers — the instances are now deaf to each other"
    sleep "$seconds"
    echo "starting redis"
    $COMPOSE up -d redis
    echo "watch tandem_antientropy_repairs_total in Grafana: it should step up"
    converged
    ;;

  rolling)
    for instance in server-1 server-2 server-3; do
      echo "restarting $instance"
      # SIGTERM, not SIGKILL: this is what a deploy does, and the server is supposed to
      # drain rather than drop connections.
      $COMPOSE restart "$instance"
      sleep 10
    done
    converged
    ;;

  *)
    echo "usage: $0 {kill-instance [name] | redis-outage [seconds] | rolling}" >&2
    exit 64
    ;;
esac
