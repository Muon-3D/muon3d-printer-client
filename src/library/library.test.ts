// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { test, type TestContext } from 'node:test';
import { createLibraryClient, createLibrarySession, LibraryError } from './index.ts';

const itemId = 'd72305b1-d898-4cdc-b630-3367e58e52b8';
const fileId = '04221e37-502c-434d-9271-9b9d0166fdc2';
const bytes = new Uint8Array([1, 2, 3, 4]);
const hash = createHash('sha256').update(bytes).digest('hex');
const item = {
  id: itemId, kind: 'plate', format: '3mf', name: 'Hinge', size_bytes: bytes.byteLength,
  sha256: hash, state: 'ready', versioned: true, version: 2, deleted_at: null,
};
const version = (number: number) => ({
  number, state: 'ready', files: [{ id: fileId, role: 'project', format: '3mf', encoding: 'identity', size_bytes: bytes.length, sha256: hash }],
});
const isCode = (code: string) => (error: unknown) => error instanceof LibraryError && error.code === code;

function json(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
}

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function server(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const mock = createServer((req, res) => void Promise.resolve().then(() => handler(req, res)).catch(error => {
    if (!res.headersSent) json(res, { error: 'mock_failure' }, 500);
    else res.destroy();
    t.diagnostic(String(error));
  }));
  await new Promise<void>(resolve => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => mock.close(() => resolve())));
  const address = mock.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

function accountSession() {
  let issued = 0;
  let account: string | null = 'owner';
  let now = 1_000_000;
  const session = createLibrarySession({
    account: () => account,
    now: () => now,
    issue: async () => ({ assertion: `mock-${++issued}`, expires_at: now / 1000 + 300 }),
  });
  return {
    session,
    issued: () => issued,
    elapse: (ms: number) => { now += ms; },
    signOut: () => { account = null; session.clear(); },
  };
}

test('lists through the owner API, shares one assertion, refreshes once after 401 and renews near expiry', async t => {
  const auth = accountSession();
  const calls: string[] = [];
  const base = await server(t, (req, res) => {
    assert.equal(req.url, '/models/v1/items?since=12&limit=25');
    const credential = req.headers.authorization ?? '';
    calls.push(credential);
    if (credential === 'Bearer mock-1') json(res, { error: 'expired' }, 401);
    else json(res, { items: [item], rev: 15, reset: false, more: true });
  });
  const client = createLibraryClient({ baseUrl: base + '/models', session: auth.session });
  const page = { since: 12, limit: 25 };
  const results = await Promise.all([client.list(page), client.list(page)]);
  assert(results.every(result => result.items[0]?.id === itemId && result.rev === 15 && result.more));
  assert.equal(auth.issued(), 2);
  assert.equal(calls.length, 4);
  auth.elapse(280_000);
  await client.list(page);
  assert.equal(auth.issued(), 3);
});

test('repeated 401 ends the operation and sign-out prevents requests', async t => {
  const auth = accountSession();
  const base = await server(t, (_req, res) => json(res, { error: { code: 'unauthorized' } }, 401));
  const client = createLibraryClient({ baseUrl: base, session: auth.session });
  await assert.rejects(client.list(), isCode('unauthorized'));
  assert.equal(auth.issued(), 2);
  auth.signOut();
  assert.throws(() => client.list(), isCode('signed_out'));
});

test('an assertion outstanding at sign-out cannot be used after same-account sign-in', async () => {
  let finish!: (answer: { assertion: string; expires_at: number }) => void;
  let pending = true;
  const session = createLibrarySession({
    account: () => 'owner',
    now: () => 0,
    issue: () => pending
      ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve({ assertion: 'mock-new', expires_at: 300 }),
  });
  const previous = session.enter().assertion();
  session.clear();
  pending = false;
  finish({ assertion: 'mock-old', expires_at: 300 });
  await assert.rejects(previous, isCode('account_changed'));
  assert.equal(await session.enter().assertion(), 'mock-new');
});

test('a Library request with an outstanding response fails closed on sign-out', async t => {
  const auth = accountSession();
  let arrived!: () => void;
  let respond!: () => void;
  const started = new Promise<void>(resolve => { arrived = resolve; });
  const released = new Promise<void>(resolve => { respond = resolve; });
  const base = await server(t, async (_req, res) => {
    arrived();
    await released;
    json(res, { items: [item], rev: 2, reset: false, more: false });
  });
  const client = createLibraryClient({ baseUrl: base, session: auth.session });
  const list = client.list();
  await started;
  auth.signOut();
  respond();
  await assert.rejects(list, isCode('account_changed'));
});

test('opens the specified ready version, rejects another file and verifies downloaded bytes', async t => {
  const auth = accountSession();
  let downloads = 0;
  let corrupt = false;
  const base = await server(t, (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer mock-1');
    switch (req.url) {
      case `/models/v1/items/${itemId}`: return json(res, item);
      case `/models/v1/items/${itemId}/versions`: return json(res, { versions: [version(1), version(2)] });
      case `/models/v1/items/${itemId}/files/${fileId}/content-url`:
        return json(res, { url: `https://models.example/v1/files/${fileId}/content`, needs_auth: true, method: 'GET' });
      case `/models/v1/files/${fileId}/content`:
        downloads += 1;
        res.end(corrupt ? Buffer.from([4, 3, 2, 1]) : bytes);
        break;
      default: res.writeHead(404).end();
    }
  });
  const client = createLibraryClient({ baseUrl: base + '/models', serviceAliases: ['https://models.example'], session: auth.session });
  const opened = await client.openById(itemId, { version: 1, file: fileId });
  assert.equal(opened.version?.number, 1);
  assert.deepEqual(opened.bytes, bytes);
  await assert.rejects(client.openById(itemId, { version: 3 }), isCode('version_missing'));
  await assert.rejects(client.openById(itemId, { file: itemId }), isCode('file_missing'));
  assert.equal(downloads, 1);
  corrupt = true;
  await assert.rejects(client.openById(itemId), isCode('corrupt_file'));
});

test('accepts an anonymous blob upload without the owner credential and only reports completion after finalize', async t => {
  const auth = accountSession();
  const writes: string[] = [];
  const blob = await server(t, async (req, res) => {
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.method, 'PUT');
    assert.deepEqual(await body(req), Buffer.from(bytes));
    writes.push('blob');
    res.writeHead(204).end();
  });
  const base = await server(t, async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer mock-1');
    if (req.url === '/v1/items') {
      assert.deepEqual(JSON.parse(String(await body(req))), {
        kind: 'model', format: 'stl', name: 'Hinge', size_bytes: bytes.length, sha256: hash,
      });
      writes.push('create');
      json(res, { item, upload: { method: 'PUT', url: blob + '/file', needs_auth: false } }, 201);
    } else {
      assert.equal(req.url, `/v1/items/${itemId}/complete`);
      writes.push('complete');
      json(res, item);
    }
  });
  const client = createLibraryClient({ baseUrl: base, session: auth.session });
  const progress: number[][] = [];
  await client.upload({ kind: 'model', format: 'stl', name: 'Hinge', bytes }, {
    onProgress: (sent, total) => progress.push([sent, total]),
  });
  assert.deepEqual(writes, ['create', 'blob', 'complete']);
  assert.deepEqual(progress, [[0, bytes.length], [bytes.length, bytes.length]]);
});

test('refuses authenticated transfers to foreign or non-file addresses before sending', async t => {
  const auth = accountSession();
  const foreign = await server(t, (_req, res) => assert.fail(`Unexpected request to ${res.req.url}`));
  let bad = foreign + `/v1/files/${fileId}/content`;
  const base = await server(t, (req, res) => {
    assert.equal(req.url, '/models/v1/items');
    json(res, { item, upload: { method: 'PUT', url: bad, needs_auth: true } });
  });
  const client = createLibraryClient({ baseUrl: base + '/models', session: auth.session });
  const input = { kind: 'model', format: 'stl', name: 'Hinge', bytes } as const;
  await assert.rejects(client.upload(input), isCode('protocol'));
  bad = base + '/models/v1/files/a/content%2f..%2f..';
  await assert.rejects(client.upload(input), isCode('protocol'));
});

test('a failed project transfer neither completes nor restarts the version write', async t => {
  const auth = accountSession();
  const calls: string[] = [];
  const base = await server(t, async (req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (req.method === 'PUT') {
      assert.deepEqual(await body(req), Buffer.from(bytes));
      return json(res, { error: 'size_mismatch' }, 422);
    }
    const request = JSON.parse(String(await body(req)));
    assert.equal(request.files[0]?.sha256, hash);
    json(res, { item, version: version(3), uploads: [{
      sha256: hash, upload: { method: 'PUT', url: `/v1/files/${fileId}/content`, needs_auth: true },
    }] }, 201);
  });
  const client = createLibraryClient({ baseUrl: base, session: auth.session });
  await assert.rejects(client.saveProject({
    item: itemId, name: 'Hinge', origin: 'save', files: [{ role: 'project', format: '3mf', encoding: 'identity', bytes }],
  }), isCode('size_mismatch'));
  assert.deepEqual(calls, [
    `POST /v1/items/${itemId}/versions`,
    `PUT /v1/files/${fileId}/content`,
  ]);
});

test('saves one version of an existing project and reports aggregate progress before completion', async t => {
  const auth = accountSession();
  const thumb = new Uint8Array([5, 6]);
  const thumbHash = createHash('sha256').update(thumb).digest('hex');
  const calls: string[] = [];
  const base = await server(t, async (req, res) => {
    const path = req.url ?? '';
    calls.push(path);
    assert.equal(req.headers.authorization, 'Bearer mock-1');
    if (req.method === 'PUT') {
      const uploaded = await body(req);
      assert.deepEqual(uploaded, Buffer.from(path.includes(fileId) ? bytes : thumb));
      res.writeHead(204).end();
      return;
    }
    if (path.endsWith('/versions/3/complete')) return json(res, { item: { ...item, version: 3 }, version: version(3) });
    assert.equal(path, `/v1/items/${itemId}/versions`);
    const manifest = JSON.parse(String(await body(req)));
    assert.deepEqual(manifest.files.map((f: { sha256: string }) => f.sha256), [hash, thumbHash]);
    json(res, {
      item, version: version(3),
      uploads: [hash, thumbHash].map((sha256, i) => ({
        sha256, upload: { method: 'PUT', url: `/v1/files/${i ? itemId : fileId}/content`, needs_auth: true },
      })),
    }, 201);
  });
  const client = createLibraryClient({ baseUrl: base, session: auth.session });
  const progress: number[][] = [];
  const result = await client.saveProject({
    item: itemId, name: 'Hinge', origin: 'save', files: [
      { role: 'project', format: '3mf', encoding: 'identity', bytes },
      { role: 'thumbnail', format: 'png', encoding: 'identity', bytes: thumb },
    ],
  }, { onProgress: (sent, total) => progress.push([sent, total]) });
  assert.equal(result.item.version, 3);
  assert.equal(result.version.number, 3);
  assert.deepEqual(progress, [[0, 6], [4, 6], [4, 6], [6, 6]]);
  assert.deepEqual(calls, [
    `/v1/items/${itemId}/versions`, `/v1/files/${fileId}/content`, `/v1/files/${itemId}/content`,
    `/v1/items/${itemId}/versions/3/complete`,
  ]);
});
