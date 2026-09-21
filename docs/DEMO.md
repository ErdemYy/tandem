# Demo

A guided walkthrough, and a script for recording one.

Nothing here is staged. Every step is something the system actually does, and the
failures are caused with a real `SIGKILL` rather than a feature flag.

## Setting up

Start the full stack — three instances behind a load balancer, which is what makes the
failure scenarios meaningful:

```bash
docker compose -f deploy/compose.yml up -d --build
```

Then create two accounts and a document with something in it:

```bash
BASE_URL=http://localhost pnpm demo:seed
```

It prints a document URL, two email addresses and a password. Open the URL in two
browser windows — an ordinary window and a private one, so the sessions do not share
cookies — and sign in as one account in each.

The text was inserted as CRDT operations over the same WebSocket the editor uses. There
is no endpoint that accepts text, so there was no other way to put it there.

## The walkthrough

### 1. Two people, one paragraph

Put both cursors in the same sentence and type at once. Not taking turns — at the same
time, in the same words.

Nothing is lost and nothing is overwritten. There is no central arbiter deciding whose
edit wins, because neither edit has to win: each character has an identity and a defined
place in the order, and both windows arrive at the same text by applying the same rule.

Watch the other window's cursor while you type above it. It stays on its character rather
than sliding, because cursors are anchored to characters rather than to offsets.

### 2. Pull the network out

In one window, open the browser's developer tools and set the network to **Offline**.
Keep typing. The editor does not stall, because it was never waiting for the server — the
tab holds the entire document.

After about twelve seconds the status in the toolbar changes to **Offline**. That delay
is real and worth pointing out: nothing announces an unplugged network, so the client
only finds out because it pings and hears nothing back.

Now reload the page while still offline. The text is still there — it came from
IndexedDB, not from the server, which has never heard of those keystrokes.

Turn the network back on. The two windows merge. Neither side lost anything, and the
other person's edits from the same period are there too.

### 3. Kill a server

While typing in both windows:

```bash
./deploy/chaos.sh kill-instance
```

That is `SIGKILL` — no graceful shutdown, no close frame, nothing told to anybody. Roughly
a third of the connections were on that instance and simply died.

The clients reconnect and resync. The load balancer's health check takes the dead
instance out of rotation within about five seconds, and when it comes back it rebuilds
its replicas from the operation log.

Keep typing throughout. Nothing is lost — measured at 3,860 operations sent and 3,860
present afterwards.

### 4. Take away the message bus

```bash
./deploy/chaos.sh redis-outage
```

Now the instances cannot hear each other at all. Keep typing in both windows.

If the two windows are on different instances, edits stop appearing for a few seconds at
a time — and then arrive in batches. Everything published while Redis was down is gone
for good, because pub/sub is at-most-once and nothing replays it. What closes the gap is
each instance re-reading the operation log every five seconds.

The counter that proves which mechanism did the work:

```bash
docker compose -f deploy/compose.yml exec server-1 \
  node -e "fetch('http://127.0.0.1:3001/metrics').then(r=>r.text()).then(t=>console.log(t.split('\n').filter(l=>l.startsWith('tandem_antientropy')).join('\n')))"
```

It goes up. Latency degraded; correctness did not.

### 5. Version history

Click **History**, save a named version, edit some more, then restore the saved one.

The restore is not a rollback and nothing is rewound. It is computed as an ordinary edit
that turns the current text into the old text, and the other window simply sees those
characters change — no reload, no conflict, no special case.

### 6. The dashboard

Grafana is on <http://localhost:3000> (`admin` / `admin`). Connections, operations per
second, propagation latency percentiles, documents in memory, tombstone ratio, and the
anti-entropy repair counter from step 4.

## A two-minute screencast

Timings assume the stack is already running and both windows are signed in and side by
side. Record at 1280×720 or larger; the toolbar text matters.

| time      | on screen                                                         | to say                                                                                                                       |
| --------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 0:00–0:10 | Both windows on the demo document                                 | "A collaborative editor. The interesting part is not the editing — it is what happens when things go wrong."                 |
| 0:10–0:30 | Type in both windows at once, in one paragraph                    | "Two people in the same sentence. No locking, no turns, no server deciding who wins. Each character knows where it belongs." |
| 0:30–0:50 | DevTools → Offline. Keep typing. Status flips to Offline. Reload. | "Network gone. Typing continues, because the whole document is in the tab. Reload while still offline — still there."        |
| 0:50–1:05 | Back online; the windows merge                                    | "Back online, and the two versions merge. Nothing had to be chosen between."                                                 |
| 1:05–1:30 | Terminal: `./deploy/chaos.sh kill-instance`, keep typing          | "Now kill a server outright while they type. Three instances, no shared memory. Clients reconnect and resync."               |
| 1:30–1:50 | Terminal: `redis-outage`, keep typing, then the repair counter    | "Take the message bus away. Edits arrive in batches instead of instantly — the operation log repairs what the bus dropped."  |
| 1:50–2:00 | Grafana dashboard                                                 | "All of it measured. The benchmarks are in the repository, including the ones where this loses to Yjs."                      |

Two things worth resisting while recording: do not cut the twelve seconds it takes to
notice the network is gone — the delay is the honest part — and do not re-record step 3
until it looks smooth. The reconnect is not instant, and showing it as it is says more
than showing it perfect.
