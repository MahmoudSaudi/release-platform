import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { pool } from '../src/db.js';
import { setReady } from '../src/state.js';

let server;
let base;

before(async () => {
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await pool.end();
});

async function call(path, init) {
  const response = await fetch(`${base}${path}`, init);
  const body = response.status === 204 ? null : await response.json();
  return { response, body };
}

const jsonPost = (path, payload) =>
  call(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

describe('health model', () => {
  it('reports liveness without touching the database', async () => {
    const { response, body } = await call('/healthz');
    assert.equal(response.status, 200);
    assert.equal(body.status, 'ok');
  });

  it('refuses traffic while not ready (the drain state)', async () => {
    setReady(false);
    const { response, body } = await call('/readyz');
    assert.equal(response.status, 503);
    assert.equal(body.status, 'draining');
  });

  it('becomes ready once the database is reachable', async () => {
    setReady(true);
    const { response, body } = await call('/readyz');
    assert.equal(response.status, 200);
    assert.equal(body.status, 'ready');
  });
});

describe('build identity', () => {
  it('exposes version, revision and runtime', async () => {
    const { response, body } = await call('/api/version');
    assert.equal(response.status, 200);
    assert.equal(typeof body.version, 'string');
    assert.equal(typeof body.gitSha, 'string');
    assert.equal(typeof body.env, 'string');
    assert.match(body.node, /^v\d+/);
  });
});

describe('items', () => {
  it('rejects an empty name', async () => {
    const { response } = await jsonPost('/api/items', { name: '   ' });
    assert.equal(response.status, 400);
  });

  it('creates, lists and deletes an item', async () => {
    const name = `test-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

    const created = await jsonPost('/api/items', { name });
    assert.equal(created.response.status, 201);
    assert.equal(created.body.name, name);

    const listed = await call('/api/items');
    assert.equal(listed.response.status, 200);
    assert.ok(listed.body.items.some((item) => item.id === created.body.id));

    const deleted = await call(`/api/items/${created.body.id}`, { method: 'DELETE' });
    assert.equal(deleted.response.status, 204);

    const missing = await call(`/api/items/${created.body.id}`, { method: 'DELETE' });
    assert.equal(missing.response.status, 404);
  });

  it('accepts the optional note added by migration 0002 and rejects oversized ones', async () => {
    const name = `note-${Date.now()}`;

    const created = await jsonPost('/api/items', { name, note: 'expand before contract' });
    assert.equal(created.response.status, 201);
    assert.equal(created.body.note, 'expand before contract');

    const omitted = await jsonPost('/api/items', { name: `${name}-plain` });
    assert.equal(omitted.response.status, 201, 'note is optional: old clients keep working');
    assert.equal(omitted.body.note, null);

    const tooLong = await jsonPost('/api/items', { name: `${name}-long`, note: 'x'.repeat(501) });
    assert.equal(tooLong.response.status, 400);

    await call(`/api/items/${created.body.id}`, { method: 'DELETE' });
    await call(`/api/items/${omitted.body.id}`, { method: 'DELETE' });
  });
});

describe('jobs', () => {
  it('enqueues a job as queued', async () => {
    const { response, body } = await jsonPost('/api/jobs', { kind: 'unit-test' });
    assert.equal(response.status, 202);
    assert.equal(body.status, 'queued');
    assert.ok(Number.isInteger(body.id));
  });
});

describe('observability surface', () => {
  it('exposes prometheus text with build identity', async () => {
    const response = await fetch(`${base}/metrics`);
    const text = await response.text();
    assert.equal(response.status, 200);
    assert.match(text, /app_info\{version="[^"]+",env="[^"]+"\} 1/);
    assert.match(text, /http_requests_total\{method="GET"/);
  });
});

describe('error handling', () => {
  it('returns json 404 for unknown routes', async () => {
    const { response, body } = await call('/nope');
    assert.equal(response.status, 404);
    assert.equal(body.error, 'not found');
  });
});
