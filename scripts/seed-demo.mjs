#!/usr/bin/env node
/**
 * Creates a demo account with a document that already has something in it.
 *
 * A collaborative editor demonstrated on an empty document is a text box. This puts
 * real content in, so the first thing anyone sees is two people editing a document that
 * looks like a document.
 *
 *   pnpm demo:seed                         against `pnpm dev`
 *   BASE_URL=http://localhost pnpm demo:seed   against the compose stack
 *
 * The text is inserted the way a client would: as CRDT operations over the WebSocket,
 * not by writing rows. There is no other way in, which is the point — the server has no
 * endpoint that accepts text.
 */

import { SequenceDoc } from '@tandem/crdt';

const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3001';
const ORIGIN = process.env.ORIGIN ?? BASE_URL;
const PASSWORD = 'a-demo-password-9921';

const DOCUMENT = `# Tandem — a demo document

Open this page in a second browser window, sign in as the other demo account, and
start typing. Both windows are editing the same document, and neither is waiting for
the other.

Things worth trying:

1. Type in both windows at once, in the same paragraph. Nothing is lost and nobody
   overwrites anybody.
2. Turn your network off, keep typing, turn it back on. The work merges.
3. Put the cursor somewhere and watch it stay put while the other window edits above
   it — cursors are anchored to characters, not to positions.
4. Kill a server instance with ./deploy/chaos.sh kill-instance and keep typing.

The text you are reading was inserted by scripts/seed-demo.mjs, as ordinary CRDT
operations over the same WebSocket the editor uses. There is no other way in.
`;

function log(message) {
  process.stdout.write(`${message}\n`);
}

async function api(path, body, cookie) {
  const response = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: ORIGIN,
      ...(cookie === undefined ? {} : { Cookie: cookie }),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`POST ${path} failed: ${response.status} ${await response.text()}`);
  }
  return response;
}

function sessionCookie(response) {
  const header = response.headers.get('set-cookie');
  if (header === null) throw new Error('no session cookie in the response');
  return header.split(';')[0];
}

async function register(email, displayName) {
  const response = await api('/auth/register', { email, password: PASSWORD, displayName });
  return sessionCookie(response);
}

/** Sends the text as CRDT operations, and waits for the server to acknowledge them. */
async function fillDocument(cookie, docId, text) {
  const ticket = (await (await api('/ws-ticket', { docId }, cookie)).json()).ticket;
  const clientId = 'demo-seed';
  const doc = new SequenceDoc(clientId);
  const update = doc.insert(0, text);

  const url = `${BASE_URL.replace(/^http/, 'ws')}/ws`;
  const socket = new WebSocket(url);

  await new Promise((resolve, reject) => {
    const failed = setTimeout(() => {
      reject(new Error('timed out waiting for the server to acknowledge the text'));
    }, 15_000);

    socket.addEventListener('error', () => {
      clearTimeout(failed);
      reject(new Error('the websocket failed to open'));
    });

    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ t: 'join', v: 1, docId, clientId, sv: {}, ticket }));
    });

    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.t === 'error') {
        clearTimeout(failed);
        reject(new Error(`server refused: ${message.code} ${message.message}`));
        return;
      }
      if (message.t === 'sync') {
        socket.send(JSON.stringify({ t: 'update', mid: 1, update }));
        return;
      }
      if (message.t === 'ack') {
        clearTimeout(failed);
        // The ack means the operations are committed, not merely received.
        socket.close();
        resolve();
      }
    });
  });
}

async function main() {
  const stamp = Date.now().toString(36);
  const first = `demo-${stamp}@example.com`;
  const second = `demo-${stamp}-b@example.com`;

  log(`seeding against ${BASE_URL}`);

  const owner = await register(first, 'Demo Owner');
  const guest = await register(second, 'Demo Guest');

  const { id: docId } = await (await api('/docs', { title: 'Tandem demo' }, owner)).json();

  await fillDocument(owner, docId, DOCUMENT);
  await api(`/docs/${docId}/members`, { email: second, role: 'editor' }, owner);

  const client = BASE_URL.includes(':3001') ? 'http://localhost:5173' : BASE_URL;

  log('');
  log('  Document   ' + `${client}/d/${docId}`);
  log('');
  log('  Owner      ' + first);
  log('  Guest      ' + second);
  log('  Password   ' + PASSWORD);
  log('');
  log('Sign in as each in a separate window, open the document, and type in both.');
  void guest;
}

await main();
