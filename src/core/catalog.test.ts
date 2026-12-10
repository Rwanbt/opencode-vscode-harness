import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  authMethods,
  CatalogReadiness,
  connectableProviders,
  connectionSummary,
  dedupeModels,
  providerLabel,
  providerRowsOf,
  searchableIntegrations,
  selectableModels,
  visibleFields,
} from './catalog';
import { IntegrationInfo, ModelInfo, ProviderInfo } from './types';

const model = (providerID: string, id: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({
  id,
  modelID: id,
  providerID,
  name: id,
  ...extra,
});

describe('catalog: model selection', () => {
  it('drops disabled providers, non-chat models and disabled models', () => {
    const providers: ProviderInfo[] = [
      { id: 'a', name: 'A', activation: 'enabled', package: 'p' },
      { id: 'b', name: 'B', activation: 'disabled', package: 'p' },
    ];
    const models = [
      model('a', 'chat-1'),
      model('a', 'embed', { type: 'embedding' }),
      model('a', 'off', { enabled: false }),
      model('b', 'hidden-by-provider'),
      model('c', 'plugin-provider'),
    ];
    assert.deepEqual(
      selectableModels(models, providers).map((entry) => `${entry.providerID}/${entry.id}`),
      ['a/chat-1', 'c/plugin-provider'],
    );
  });

  it('keeps models of plugins that have no provider definition', () => {
    assert.equal(selectableModels([model('webbridge', 'x')], []).length, 1);
  });

  it('de-duplicates by provider and model id, keeping the first', () => {
    const models = [model('p', 'm', { name: 'first' }), model('p', 'm', { name: 'second' }), model('q', 'm')];
    assert.deepEqual(
      dedupeModels(models).map((entry) => `${entry.providerID}/${entry.id}:${entry.name}`),
      ['p/m:first', 'q/m:m'],
    );
  });

  it('labels providers from the server definition', () => {
    assert.equal(providerLabel('opencode-go', [{ id: 'opencode-go', name: 'OpenCode Go', activation: 'enabled', package: 'p' }]), 'OpenCode Go');
    assert.equal(providerLabel('nope'), 'nope');
  });
});

describe('catalog: readiness polling', () => {
  it('keeps polling while the catalog is empty', () => {
    const readiness = new CatalogReadiness();
    assert.equal(readiness.observe({ models: [], providers: [] }), false);
  });

  it('stops when the list grew, then settles when it stops growing', () => {
    const readiness = new CatalogReadiness();
    assert.equal(readiness.observe({ models: [], providers: [] }), false);
    // Cold location: partial answers while config services boot.
    assert.equal(readiness.observe({ models: [model('p', '1')], providers: [] }), false);
    assert.equal(readiness.observe({ models: [model('p', '1'), model('p', '2')], providers: [] }), false);
    // Full catalog: same count twice → settled.
    assert.equal(readiness.observe({ models: [model('p', '1'), model('p', '2')], providers: [] }), true);
    assert.equal(readiness.settled, true);
  });

  it('does not settle on a dip after a larger answer', () => {
    const readiness = new CatalogReadiness();
    assert.equal(readiness.observe({ models: [], providers: [] }), false);
    assert.equal(readiness.observe({ models: [model('p', '1'), model('p', '2'), model('p', '3')], providers: [] }), false);
    // Mid-boot the server can answer fewer models than the previous poll.
    assert.equal(readiness.observe({ models: [model('p', '1')], providers: [] }), false, JSON.stringify(readiness.state));
    assert.equal(readiness.observe({ models: [model('p', '1')], providers: [] }), true, 'a repeated dip is stable');
  });

  it('gives up on an empty catalog only after the configured polls', () => {
    const readiness = new CatalogReadiness();
    const answers = Array.from({ length: readiness.maxEmptyPolls }, () => readiness.observe({ models: [], providers: [] }));
    assert.deepEqual(
      answers,
      Array.from({ length: readiness.maxEmptyPolls }, (_, index) => index === readiness.maxEmptyPolls - 1),
      'empty answers keep the loop waiting until the budget is spent',
    );
    assert.equal(readiness.settled, false);
    // A later, non-empty answer still settles (the view retries on events).
    assert.equal(readiness.observe({ models: [model('p', '1')], providers: [] }), false);
    assert.equal(readiness.observe({ models: [model('p', '1')], providers: [] }), true);
    assert.equal(readiness.settled, true);
  });
});

describe('catalog: auth methods', () => {
  const integration: IntegrationInfo = {
    id: 'openai',
    name: 'OpenAI',
    methods: [
      { type: 'env', names: ['OPENAI_API_KEY'] },
      { type: 'key' },
      { type: 'oauth', id: 'chatgpt-browser', label: 'Codex browser' },
    ],
    connections: [],
  };

  it('orders sign-ins before keys and env vars', () => {
    const methods = authMethods(integration);
    assert.deepEqual(
      methods.map((method) => `${method.kind}:${method.id}`),
      ['oauth:chatgpt-browser', 'key:key', 'env:env'],
    );
  });

  it('gives unlabelled methods a readable label', () => {
    const methods = authMethods(integration);
    assert.equal(methods[1].label, 'OpenAI — API key');
    assert.equal(methods[2].label, 'OpenAI — Environment variable (OPENAI_API_KEY)');
  });

  it('offers only key/oauth once a connection exists', () => {
    const methods = authMethods({ ...integration, connections: [{ type: 'credential', id: 'c1', label: 'OpenAI', method: 'oauth' }] });
    assert.deepEqual(
      methods.map((method) => method.kind),
      ['oauth', 'key'],
    );
  });

  it('applies form conditions', () => {
    const fields = [
      { key: 'deploymentType', type: 'string' as const, required: true, options: [{ value: 'github.com', label: 'GitHub.com' }] },
      { key: 'enterpriseUrl', type: 'string' as const, when: [{ key: 'deploymentType', op: 'eq' as const, value: 'enterprise' }] },
    ];
    assert.deepEqual(
      visibleFields(fields, { deploymentType: 'github.com' }).map((field) => field.key),
      ['deploymentType'],
    );
    assert.deepEqual(
      visibleFields(fields, { deploymentType: 'enterprise' }).map((field) => field.key),
      ['deploymentType', 'enterpriseUrl'],
    );
  });

  it('keeps hidden fields so their defaults can be applied', () => {
    const fields = [{ key: 'server', type: 'string' as const, hidden: true, default: 'https://opencode.ai/console' }];
    assert.equal(visibleFields(fields).length, 1);
  });
});

describe('catalog: connections', () => {
  it('summarises a stored key and a missing one', () => {
    assert.deepEqual(connectionSummary(undefined), { connected: false, detail: '' });
    assert.deepEqual(
      connectionSummary({ id: 'x', name: 'X', methods: [], connections: [{ type: 'credential', id: 'c', label: 'Work', method: 'key' }] }),
      { connected: true, detail: 'Work' },
    );
    assert.deepEqual(
      connectionSummary({ id: 'x', name: 'X', methods: [], connections: [{ type: 'env', name: 'X_API_KEY' }] }),
      { connected: true, detail: 'X_API_KEY' },
    );
    assert.deepEqual(connectionSummary({ id: 'x', name: 'X', methods: [], connections: [] }), { connected: false, detail: '' });
  });

  it('pairs providers with connectable integrations', () => {
    const providers: ProviderInfo[] = [
      { id: 'openai', name: 'OpenAI', activation: 'enabled', package: 'p', integrationID: 'openai' },
      { id: 'plugin', name: 'Plugin', activation: 'enabled', package: 'p' },
    ];
    const integrations: IntegrationInfo[] = [{ id: 'openai', name: 'OpenAI', methods: [], connections: [] }];
    assert.deepEqual(
      connectableProviders(providers, integrations).map((entry) => entry.integration.id),
      ['openai'],
    );
  });

  it('searches integrations with connected ones first', () => {
    const integrations: IntegrationInfo[] = [
      { id: 'zz-unconnected', name: 'Zeta', methods: [{ type: 'key' }], connections: [] },
      { id: 'connected', name: 'Alpha', methods: [{ type: 'key' }], connections: [{ type: 'credential', id: 'c', label: 'A', method: 'key' }] },
      { id: 'no-method', name: 'Nothing', methods: [], connections: [] },
    ];
    assert.deepEqual(
      searchableIntegrations(integrations, '').map((entry) => entry.id),
      ['connected', 'zz-unconnected'],
    );
    assert.deepEqual(
      searchableIntegrations(integrations, 'zeta').map((entry) => entry.id),
      ['zz-unconnected'],
    );
  });

  it('builds provider rows with model counts', () => {
    const providers: ProviderInfo[] = [
      { id: 'openai', name: 'OpenAI', activation: 'enabled', package: 'p', integrationID: 'openai' },
      { id: 'anthropic', name: 'Anthropic', activation: 'enabled', package: 'p', integrationID: 'anthropic' },
    ];
    const integrations: IntegrationInfo[] = [
      { id: 'openai', name: 'OpenAI', methods: [{ type: 'key' }], connections: [{ type: 'credential', id: 'c', label: 'OpenAI', method: 'oauth' }] },
      { id: 'anthropic', name: 'Anthropic', methods: [{ type: 'key' }], connections: [] },
    ];
    const rows = providerRowsOf([model('openai', 'gpt'), model('openai', 'o3')], providers, integrations);
    assert.deepEqual(
      rows.map((row) => `${row.id}:${row.modelCount}:${row.connected}`),
      ['openai:2:true', 'anthropic:0:false'],
    );
  });
});
