import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS } from '../src/mcp.js';
import { SOURCES } from '../src/listener.js';
import { ACTION_TYPES } from '../src/actions.js';

// What a client needs to pick and call a tool: annotations, a description for every
// parameter, and an add_listener text that names every source type and action there is.
test('every tool says whether it only reads and describes each parameter', () => {
  for (const t of TOOLS) {
    assert.equal(typeof t.annotations?.readOnlyHint, 'boolean', `${t.name} says whether it only reads`);
    for (const [k, v] of Object.entries(t.inputSchema.properties ?? {})) assert.ok(v.description, `${t.name}.${k} has a description`);
  }
});

test('add_listener names every source type and action', () => {
  const add = TOOLS.find((t) => t.name === 'add_listener').description;
  for (const type of [...Object.keys(SOURCES), ...ACTION_TYPES]) assert.match(add, new RegExp(`\\b${type}\\b`), `add_listener names ${type}`);
});
