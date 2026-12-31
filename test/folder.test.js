import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs, { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { sink, tmp, until } from './helpers.js';
import { Listener, normalize } from '../src/listener.js';

const rest = (n = 200) => new Promise((r) => setTimeout(r, n));

function watch(t, more = {}, prepare = () => {}) {
  const dir = tmp('fourtheye-folder-');
  prepare(dir);
  const out = sink();
  const stateDir = tmp();
  const start = () => new Listener(normalize({ id: 'f', source: { type: 'folder', path: dir, every: '40ms', ...more }, do: out.action }), { stateDir, onAlert: () => {} }).start();
  const w = { dir, file: (...p) => path.join(dir, ...p), names: () => out.read().map((e) => `${e.data.change} ${path.relative(dir, e.data.path)}`), read: out.read, l: start() };
  w.restart = async () => { await w.l.stop(); w.l = start(); };
  w.ready = () => until(() => w.l.health[0].okAt);
  t.after(() => w.l.stop());
  return w;
}

test('a new file acts once; the ones already there do not', async (t) => {
  const w = watch(t, {}, (d) => writeFileSync(path.join(d, 'old.pdf'), 'x'));
  await w.ready();
  writeFileSync(w.file('Receipt.PDF'), 'total 12');
  await until(() => w.read().length === 1);
  const { data } = w.read()[0];
  assert.deepEqual([data.name, data.type, data.size, data.path], ['Receipt.PDF', 'pdf', 8, w.file('Receipt.PDF')]);
  appendFileSync(w.file('Receipt.PDF'), ' more');
  await rest();
  assert.equal(w.read().length, 1);
});

test('a file still being written waits until it stops growing', async (t) => {
  const w = watch(t, { every: '400ms' });
  await w.ready();
  for (let i = 0; i < 40; i++) { appendFileSync(w.file('voice.m4a'), 'x'.repeat(100)); await rest(25); }
  await until(() => w.read().length === 1);
  await rest();
  assert.deepEqual(w.read().map((e) => e.data.size), [4000]);
});

test('hidden and half-downloaded files are left out until they get their real name', async (t) => {
  const w = watch(t);
  await w.ready();
  for (const f of ['.DS_Store', 'book.pdf.crdownload', '~$draft.docx']) writeFileSync(w.file(f), 'x');
  await rest();
  assert.deepEqual(w.names(), []);
  renameSync(w.file('book.pdf.crdownload'), w.file('book.pdf'));
  await until(() => w.names().length === 1);
  assert.deepEqual(w.names(), ['added book.pdf']);
});

test('a renamed file is not new, a file with a used name is', async (t) => {
  const w = watch(t, {}, (d) => writeFileSync(path.join(d, 'a.txt'), 'one'));
  await w.ready();
  renameSync(w.file('a.txt'), w.file('b.txt'));
  await rest();
  assert.deepEqual(w.names(), []);
  writeFileSync(w.file('a.txt'), 'another');
  await until(() => w.names().length === 1);
  assert.deepEqual(w.names(), ['added a.txt']);
});

test('files that arrive while it is stopped are told of on the next start', async (t) => {
  const w = watch(t, {}, (d) => writeFileSync(path.join(d, 'old.txt'), 'x'));
  await w.ready();
  await w.l.stop();
  writeFileSync(w.file('meanwhile.txt'), 'x');
  await w.restart();
  await until(() => w.names().length === 1);
  await rest();
  assert.deepEqual(w.names(), ['added meanwhile.txt']);
});

test('edits and folders inside only when asked for', async (t) => {
  const prepare = (d) => { mkdirSync(path.join(d, 'in')); writeFileSync(path.join(d, 'in', 'n.md'), 'x'); };
  const plain = watch(t, {}, prepare);
  const all = watch(t, { deep: true, changes: true }, prepare);
  await Promise.all([plain.ready(), all.ready()]);
  for (const w of [plain, all]) { appendFileSync(w.file('in', 'n.md'), 'yz'); writeFileSync(w.file('in', 'new.md'), 'x'); }
  await until(() => all.names().length === 2);
  assert.deepEqual(all.names().sort(), [`added ${path.join('in', 'new.md')}`, `changed ${path.join('in', 'n.md')}`]);
  assert.deepEqual(plain.names(), []);
});

test('a folder that goes away is an error, and its files are not new when it returns', async (t) => {
  const w = watch(t, {}, (d) => writeFileSync(path.join(d, 'a.txt'), 'x'));
  await w.ready();
  const away = `${w.dir}-away`;
  renameSync(w.dir, away);
  await until(() => w.l.health[0].failingSince);
  assert.match(w.l.health[0].lastError, /there is no folder/);
  renameSync(away, w.dir);
  await until(() => !w.l.health[0].failingSince);
  await rest();
  assert.deepEqual(w.names(), []);
  rmSync(w.dir, { recursive: true });
});

test('a quiet folder is left alone, and a new file is still heard within a moment', async (t) => {
  const w = watch(t, { every: '5s' }, (d) => writeFileSync(path.join(d, 'old.txt'), 'x'));
  await w.ready();
  await rest(400); // whatever the system still had to say about old.txt
  const quiet = w.l.health[0].okAt;
  await rest(1000);
  assert.equal(w.l.health[0].okAt, quiet, 'not looked through again');
  const start = Date.now();
  writeFileSync(w.file('new.txt'), 'x');
  await until(() => w.names().length === 1);
  assert.ok(Date.now() - start < 4000, `${Date.now() - start} ms`);
});

test('a file from before the wait began counts by its date', async (t) => {
  const w = watch(t, {}, (d) => writeFileSync(path.join(d, 'backup.tar'), 'x'));
  await w.l.stop();
  const l = new Listener(normalize({ id: 'b', source: { type: 'folder', path: w.dir, every: '40ms' }, missing: { by: '23:59', since: '1h', once: true }, do: [] }), { stateDir: tmp(), onAlert: () => {} }).start();
  await until(() => l.status === 'done');
  assert.equal(l.state.recent.at(-1).outcome, 'had already happened');
});

test('a file the system never reports is found by looking', async (t) => {
  const real = fs.watch;
  fs.watch = () => Object.assign(new EventEmitter(), { close() {} }); // a watcher that says nothing
  syncBuiltinESMExports();
  t.after(() => { fs.watch = real; syncBuiltinESMExports(); });
  const w = watch(t);
  await w.ready();
  writeFileSync(w.file('a.txt'), 'hi');
  await until(() => w.read().length === 1);
  assert.deepEqual(w.names(), ['added a.txt']);
});
