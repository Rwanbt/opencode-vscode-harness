import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';

import {
  applyCustomProvider,
  configDocumentOf,
  customProvidersOf,
  envVarFor,
  integrationIDFor,
  isCustomProvider,
  parseConfigText,
  readConfigDocument,
  removeCustomProvider,
  sanitizeBaseURL,
  sanitizeProviderID,
  saveCustomProvider,
  stripJsoncComments,
  writeConfigDocument,
  OPENAI_COMPATIBLE_PACKAGE,
  type SaveCustomProviderHost,
} from './customProviders';
import { opencodeKeyOf } from './opencodeClient';
import type { ConfigEntry } from './types';

const DOCUMENT: ConfigEntry = {
  type: 'document',
  path: '/home/u/.config/opencode/opencode.jsonc',
  info: {
    $schema: 'https://opencode.ai/config.json',
    providers: {
      'opencode-go': { settings: { baseURL: 'https://opencode.ai/inference/go/openai/v1' } },
      'my-llm': { package: OPENAI_COMPATIBLE_PACKAGE, name: 'My LLM', settings: { baseURL: 'http://localhost:11434/v1' }, models: { qwen: { name: 'Qwen' } } },
    },
  },
};

function tempConfig(text?: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'opencode-config-'));
  const path = join(dir, 'opencode.jsonc');
  if (text !== undefined) writeFileSync(path, text);
  return { dir, path };
}

describe('custom provider config document (§9.25)', () => {
  it('parses jsonc with comments and trailing commas', () => {
    const text = `{
      // the schema
      "$schema": "https://opencode.ai/config.json",
      /* providers */
      "providers": { "a": { "settings": { "baseURL": "http://x/v1" }, }, },
    }`;
    const parsed = parseConfigText(text);
    assert.equal(parsed?.$schema, 'https://opencode.ai/config.json');
    assert.deepEqual(Object.keys((parsed?.providers as Record<string, unknown>) ?? {}), ['a']);
  });

  it('blanks comments without moving offsets', () => {
    const text = '{"a": // note\n 1}';
    const stripped = stripJsoncComments(text);
    assert.equal(stripped.length, text.length);
    assert.equal(JSON.parse(stripped).a, 1);
  });

  it('picks the document entry that has a path', () => {
    const entries: ConfigEntry[] = [{ type: 'directory', path: '/home/u/.opencode' }, DOCUMENT];
    assert.equal(configDocumentOf(entries)?.path, DOCUMENT.type === 'document' ? DOCUMENT.path : undefined);
    assert.equal(configDocumentOf([{ type: 'directory', path: '/x' }]), undefined);
  });

  it('lists the OpenAI-compatible providers, with their models and base URL', () => {
    const providers = customProvidersOf([DOCUMENT]);
    assert.deepEqual(
      providers.map((provider) => provider.id).sort(),
      ['my-llm', 'opencode-go'],
      'every provider with a settings.baseURL is editable',
    );
    const mine = providers.find((provider) => provider.id === 'my-llm');
    assert.deepEqual(mine, { id: 'my-llm', name: 'My LLM', baseURL: 'http://localhost:11434/v1', models: [{ id: 'qwen', name: 'Qwen' }] });
    assert.equal(isCustomProvider('plain', { package: 'x' }), false);
  });

  it('writes the OpenAI-compatible template into the document, creating it when missing', () => {
    const { dir, path } = tempConfig('{\n  // keep me\n  "providers": {}\n}\n');
    try {
      const config = readConfigDocument(path);
      const next = applyCustomProvider(config, {
        id: 'my-llm',
        name: 'My LLM',
        baseURL: 'http://localhost:11434/v1',
        models: [{ id: 'qwen3-coder', name: 'Qwen3 Coder' }],
      });
      writeConfigDocument(path, next);
      const written = JSON.parse(readFileSync(path, 'utf8')) as { providers: Record<string, any> };
      assert.equal(written.providers['my-llm'].package, OPENAI_COMPATIBLE_PACKAGE);
      assert.equal(written.providers['my-llm'].settings.baseURL, 'http://localhost:11434/v1');
      assert.deepEqual(written.providers['my-llm'].models, { 'qwen3-coder': { name: 'Qwen3 Coder' } });
      assert.equal(written.providers['my-llm'].name, 'My LLM');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges an existing provider instead of dropping its models or apiKey', () => {
    const config = {
      providers: {
        mine: { package: OPENAI_COMPATIBLE_PACKAGE, settings: { baseURL: 'http://old/v1', apiKey: '{env:KEEP}' }, models: { a: { name: 'A' } } },
      },
    };
    const next = applyCustomProvider(config, { id: 'mine', name: 'Mine', baseURL: 'http://new/v1', models: [{ id: 'b', name: '' }] });
    const provider = (next.providers as Record<string, any>).mine;
    assert.equal(provider.settings.baseURL, 'http://new/v1');
    assert.equal(provider.settings.apiKey, '{env:KEEP}', 'an existing key reference is kept');
    assert.deepEqual(Object.keys(provider.models).sort(), ['a', 'b']);
    assert.equal(provider.models.b.name, 'b', 'an empty model name defaults to its id');
  });

  it('references an environment variable when the key cannot be stored by the server', () => {
    const next = applyCustomProvider({}, { id: 'qwen', name: 'Qwen', baseURL: 'http://h/v1', models: [], envVar: envVarFor('qwen') });
    assert.equal((next.providers as Record<string, any>).qwen.settings.apiKey, '{env:OPENCODE_CUSTOM_QWEN_API_KEY}');
  });

  it('removes a provider', () => {
    const next = removeCustomProvider({ providers: { a: {}, b: {} } }, 'a');
    assert.deepEqual(Object.keys(next.providers as Record<string, unknown>), ['b']);
  });

  it('validates ids and base URLs', () => {
    assert.equal(sanitizeProviderID('My LLM!'), 'my-llm');
    assert.equal(sanitizeProviderID('   '), undefined);
    assert.equal(sanitizeBaseURL('http://localhost:11434/v1/'), 'http://localhost:11434/v1');
    assert.equal(sanitizeBaseURL('localhost:11434'), undefined);
    assert.equal(sanitizeBaseURL('ftp://x'), undefined);
  });
});

describe('saveCustomProvider (temp config, fake server)', () => {
  function host(path: string, overrides: Partial<SaveCustomProviderHost> = {}): SaveCustomProviderHost & { calls: string[]; keys: string[] } {
    const calls: string[] = [];
    const keys: string[] = [];
    return {
      calls,
      keys,
      config: async () => [{ type: 'document', path, info: readConfigDocument(path) }],
      reload: async () => {
        calls.push('reload');
      },
      storeKey: async (integrationID, key) => {
        keys.push(`${integrationID}:${key}`);
        return true;
      },
      ...overrides,
    };
  }

  it('writes the document, stores the key through the server and reloads', async () => {
    const { dir, path } = tempConfig('{"providers":{}}\n');
    try {
      const fake = host(path);
      const result = await saveCustomProvider(fake, {
        id: 'my-llm',
        name: 'My LLM',
        baseURL: 'http://localhost:11434/v1',
        apiKey: 'sk-secret-value',
        models: [{ id: 'qwen', name: 'Qwen' }],
      });
      assert.equal(result.provider.id, 'my-llm');
      assert.equal(result.keyStorage, 'credential');
      assert.equal(result.keyTarget, integrationIDFor('my-llm'));
      assert.deepEqual(fake.keys, [`${integrationIDFor('my-llm')}:sk-secret-value`]);
      assert.deepEqual(fake.calls, ['reload']);
      const written = readFileSync(path, 'utf8');
      assert.ok(!written.includes('sk-secret-value'), 'the key is never written to the config document');
      const parsed = JSON.parse(written) as { providers: Record<string, any> };
      assert.equal(parsed.providers['my-llm'].settings.baseURL, 'http://localhost:11434/v1');
      assert.deepEqual(result.warnings, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to the env-secret store when the key store refuses', async () => {
    const { dir, path } = tempConfig('{"providers":{}}\n');
    try {
      const secrets: string[] = [];
      const fake = host(path, {
        storeKey: async () => false,
        setEnvSecret: async (name, value) => {
          secrets.push(`${name}=${value}`);
          return true;
        },
      });
      const result = await saveCustomProvider(fake, { id: 'qwen', name: 'Qwen', baseURL: 'http://h/v1', apiKey: 'k', models: [] });
      assert.equal(result.keyStorage, 'env-secret');
      assert.deepEqual(secrets, [`${envVarFor('qwen')}=k`]);
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { providers: Record<string, any> };
      assert.equal(parsed.providers.qwen.settings.apiKey, `{env:${envVarFor('qwen')}}`);
      assert.equal(result.warnings.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses an invalid URL or a document-less server, and never leaks the key in errors', async () => {
    const { dir, path } = tempConfig('{}\n');
    try {
      await assert.rejects(() => saveCustomProvider(host(path), { id: 'x', name: 'X', baseURL: 'nope', models: [] }), /absolute http\(s\) URL/);
      await assert.rejects(() => saveCustomProvider(host(path), { id: '', name: 'X', baseURL: 'http://h/v1', models: [] }), /provider id/);
      const noDocument: SaveCustomProviderHost = { config: async () => [], reload: async () => undefined };
      await assert.rejects(() => saveCustomProvider(noDocument, { id: 'x', name: 'X', baseURL: 'http://h/v1', models: [] }), /no config document/);
      const refusing = host(path, { storeKey: async () => false, setEnvSecret: async () => false });
      await assert.rejects(
        () => saveCustomProvider(refusing, { id: 'x', name: 'X', baseURL: 'http://h/v1', apiKey: 'sk-hidden', models: [] }),
        (error: Error) => !error.message.includes('sk-hidden') && /API key could not be stored/.test(error.message),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('OpenCode Go key from the server credential store (§9.2)', () => {
  it('prefers the active opencode key credential', () => {
    const entries = [
      { id: 'c1', integrationID: 'opencode', active: false, value: { type: 'key', key: 'inactive' } },
      { id: 'c2', integrationID: 'opencode', active: true, value: { type: 'key', key: 'active' } },
      { id: 'c3', integrationID: 'anthropic', active: true, value: { type: 'oauth', access: 'x' } },
    ];
    assert.equal(opencodeKeyOf(entries), 'active');
    assert.equal(opencodeKeyOf([entries[0]]), 'inactive');
    assert.equal(opencodeKeyOf([]), undefined);
    assert.equal(opencodeKeyOf([{ integrationID: 'opencode', active: true, value: { type: 'oauth', access: 'x' } }]), undefined);
  });
});
