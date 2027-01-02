import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers.js';
import { checkRule, matches } from '../src/util.js';

const job = (title, location) => ({ data: { title, location } });

test('any, all and not add to the fields beside them, and do not replace them', () => {
  const rule = { 'data.title': { contains: 'designer' }, any: [{ 'data.location': { contains: 'india' } }, { 'data.location': 'Remote' }], not: { 'data.title': { contains: 'intern' } } };
  checkRule(rule);
  assert.equal(matches(rule, job('Product Designer', 'Pune, India')), true);
  assert.equal(matches(rule, job('Designer', 'Remote')), true);
  assert.equal(matches(rule, job('Backend Engineer', 'Pune, India')), false, 'the title counts too');
  assert.equal(matches(rule, job('Designer', 'Berlin')), false, 'any counts too');
  assert.equal(matches(rule, job('Designer Intern', 'Remote')), false, 'not counts too');
  assert.equal(matches({ all: [{ 'data.title': 'a' }], 'data.location': 'b' }, job('a', 'c')), false);
});

test('a mistake beside any, all or not is still found', () => {
  assert.throws(() => checkRule({ any: [{ 'data.a': 1 }], 'data.b': { smaller: 3 } }), /smaller/);
  assert.throws(() => checkRule({ 'data.b': 1, not: { 'data.a': { smaller: 3 } } }), /smaller/);
});

test('a listener whose rule could never work is refused when it is added, and told why', async () => {
  const { normalize } = await import('../src/listener.js');
  const make = (when) => () => normalize({ id: 'x', source: { type: 'webhook' }, when });
  assert.throws(make({ 'data.title': { matches: 'designer' } }), /listener x: "when".*unknown rule operator "matches" \(known: .*regex/);
  assert.throws(make({ 'data.title': { regex: '(' } }), /listener x: "when"/);
  assert.throws(make({ 'data.title': { not: { contains: 'a' } } }), /listener x: "when".*"not"/);
  assert.throws(make({ $or: [{ 'data.title': 'a' }] }), /listener x: "when".*"any"/);
  assert.throws(make([{ 'data.title': 'a' }]), /listener x: "when".*"any"/);
  assert.doesNotThrow(make({ 'data.title': { contains: 'a' }, 'data.tags': { in: ['b'] }, 'data.list': { some: { name: 'c' } } }));
  assert.doesNotThrow(make(undefined));
});
