import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { tmp } from './helpers.js';
import { Daemon } from '../src/daemon.js';

/** A raw request, so the test can set Host and Origin as a browser would. */
const send = (port, method, path, headers = {}, body) =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(body);
  });

const def = JSON.stringify({ id: 'x', source: { type: 'webhook' } });

test('a web page cannot use the local API', async () => {
  const daemon = await new Daemon({ dir: tmp(), port: 0, stateDir: tmp() }).start();
  const { port } = daemon;
  try {
    const page = { origin: 'https://evil.example', 'content-type': 'text/plain' };
    assert.equal(await send(port, 'POST', '/listeners', page, def), 403);
    assert.equal(await send(port, 'GET', '/listeners', { 'sec-fetch-site': 'cross-site' }), 403);
    assert.equal(await send(port, 'GET', '/listeners', { host: `evil.example:${port}` }), 403, 'DNS rebinding');
    assert.equal(daemon.listeners.size, 0);

    assert.equal(await send(port, 'POST', '/listeners', {}, def), 201, 'a local program still can');
    assert.equal(await send(port, 'GET', '/listeners', { host: `localhost:${port}` }), 200);
    assert.equal(await send(port, 'POST', '/hooks/x', { host: 'tunnel.example' }, '{"a":1}'), 202, 'hooks still arrive through a tunnel');
  } finally {
    await daemon.stop();
  }
});

test('with a token, the token decides', async () => {
  process.env.FOURTHEYE_TOKEN = 'secret';
  const daemon = await new Daemon({ dir: tmp(), port: 0, stateDir: tmp() }).start();
  try {
    const host = 'fourtheye.example';
    assert.equal(await send(daemon.port, 'GET', '/listeners', { host }), 401);
    assert.equal(await send(daemon.port, 'GET', '/listeners', { host, authorization: 'Bearer secret' }), 200);
  } finally {
    delete process.env.FOURTHEYE_TOKEN;
    await daemon.stop();
  }
});
