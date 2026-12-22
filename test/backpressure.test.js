import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matches } from '../src/util.js';

test('notInFile drops events the woken agent listed, and lets everything through without the list', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bp-'));
  const file = join(dir, 'full.json');
  const rule = { 'data.repository_url': { notInFile: file } };
  const ev = (repo) => ({ data: { repository_url: `https://api.github.com/repos/${repo}` } });
  try {
    assert.equal(matches(rule, ev('a/b')), true, 'no file: nothing is held back');
    writeFileSync(file, JSON.stringify(['a/b']));
    assert.equal(matches(rule, ev('a/b')), false, 'listed repo is held back');
    assert.equal(matches(rule, ev('x/a/b')), false, 'matches on the path suffix');
    assert.equal(matches(rule, ev('c/ab')), true, 'not a substring match');
    assert.equal(matches({ 'data.repository_url': { inFile: file } }, ev('a/b')), true);

    writeFileSync(file, JSON.stringify([]));
    const later = new Date(Date.now() + 5000);
    utimesSync(file, later, later);
    assert.equal(matches(rule, ev('a/b')), true, 'the agent emptied the list: events flow again');

    writeFileSync(file, '{not json');
    utimesSync(file, new Date(Date.now() + 10000), new Date(Date.now() + 10000));
    assert.equal(matches(rule, ev('a/b')), true, 'a broken list lets events through');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
