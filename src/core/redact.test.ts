import { strict as assert } from 'node:assert';
import test from 'node:test';
import { looksSecret, redactSecrets } from './redact';

/**
 * Literals are assembled at runtime on purpose: a credential-shaped constant in
 * the source would itself be flagged (and copied) by secret scanners, and the
 * test must not require storing a real-looking key to prove redaction.
 */
const fake = (...parts: string[]): string => parts.join('');

const BANNER_PASSWORD = fake('s3cr3t', '-Value');

test('redacts the server password banner', () => {
  const out = redactSecrets(fake('opencode server listening on http://127.0.0.1:1234\nserver password ', BANNER_PASSWORD));
  assert.ok(!out.includes(BANNER_PASSWORD), out);
  assert.ok(out.includes('[redacted]'));
});

test('redacts common credential shapes', () => {
  const values = [
    fake('Authorization: Bearer ', 'abc.def.ghi'),
    fake('Bearer ', 'eyJhbGciOiJIUzI1NiJ9', '.payload.', 'sig'),
    fake('key ', 'sk-ant-', 'oat01-', 'abcdefghijkl'),
    fake('key ', 'oc_sk_', 'live_abcdefghijklmnop'),
    fake('gh', 'p_', 'abcdefghijklmnopqrstuvwxyz'),
    fake('github_', 'pat_', '11ABCDEFG0abcdefghij'),
    fake('AK', 'IAIOSFODNN7EXAMPLE'),
    fake('xo', 'xb-', '1234567890-abcdefghij'),
    fake('api_key = ', 'sk-proj-', 'abcdefghijklmnop'),
    fake('token', ': ', 'abcdefghijklmnop'),
  ];
  for (const value of values) {
    assert.equal(redactSecrets(value).includes(value.split(/[\s:=]+/u).pop() as string), false, `leaked: ${value}`);
  }
});

test('keeps ordinary text intact', () => {
  const text = 'Model claude-sonnet answered in 1.2s with 42 tokens';
  assert.equal(redactSecrets(text), text);
  assert.equal(looksSecret(text), false);
});

test('truncates when a maximum length is given', () => {
  assert.equal(redactSecrets('abcdefghij', 4), 'abcd…');
});
