import { test } from 'node:test';
import assert from 'node:assert/strict';
import { htmlText } from '../src/page.js';
import { textPart } from '../src/sources/imap.js';

test('the text of an email is its plain part, wherever it is nested, and never an attachment', () => {
  const plain = { part: '1.1', type: 'text/plain' };
  const html = { part: '1.2', type: 'text/html' };
  const attached = { part: '2', type: 'text/plain', disposition: 'attachment' };
  const mixed = { type: 'multipart/mixed', childNodes: [attached, { type: 'multipart/alternative', childNodes: [html, plain] }] };
  assert.equal(textPart(mixed), plain);
  assert.equal(textPart({ type: 'multipart/mixed', childNodes: [attached, html] }), html);
  assert.equal(textPart(attached), undefined);
  assert.equal(textPart(undefined), undefined);
});

test('an HTML-only email reads as text, even when cut off mid-tag', () => {
  assert.equal(htmlText('<style>p{color:red}</style><p>Invoice &amp; receipt <b>needed</b></p><p>Today&#33;</p>'), 'Invoice & receipt needed\nToday!');
  assert.equal(htmlText('<p>Hello</p><a href="https://x.exam'), 'Hello');
  assert.equal(htmlText('<p>Hello</p><style>p{colo'), 'Hello');
  assert.equal(htmlText('&amp;lt;script&amp;gt;'), '&lt;script&gt;', 'decoded once, not twice');
});
