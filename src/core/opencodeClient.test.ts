import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dispatchFrame, OpenCodeClient, readEventStream } from './opencodeClient';
import type { ServerEvent } from './types';

function fakeResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

function recordingFetch(handler: (recorded: Recorded) => Response | Promise<Response>): { fetchImpl: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries((init?.headers as Record<string, string>) ?? {})) {
      headers[key.toLowerCase()] = value;
    }
    const recorded: Recorded = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(recorded);
    return handler(recorded);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function sseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe('OpenCodeClient', () => {
  it('sends HTTP basic auth for the opencode user', async () => {
    const { fetchImpl, calls } = recordingFetch(() => fakeResponse({ version: '2.4.6', pid: 7 }));
    const client = new OpenCodeClient({ baseUrl: 'http://127.0.0.1:49374/', password: 'secret', fetchImpl });
    const info = await client.info();
    assert.equal(info.version, '2.4.6');
    assert.equal(calls[0].url, 'http://127.0.0.1:49374/api/info');
    assert.equal(calls[0].headers.authorization, `Basic ${Buffer.from('opencode:secret').toString('base64')}`);
  });

  it('omits the auth header when no password is configured', async () => {
    const { fetchImpl, calls } = recordingFetch(() => fakeResponse({ data: [] }));
    const client = new OpenCodeClient({ baseUrl: 'http://127.0.0.1:1', fetchImpl });
    await client.listSessions();
    assert.equal(calls[0].headers.authorization, undefined);
  });

  it('adds the location directory as a deepObject query parameter', async () => {
    const { fetchImpl, calls } = recordingFetch(() => fakeResponse({ data: [] }));
    const client = new OpenCodeClient({ baseUrl: 'http://h:1', directory: '/work/project', fetchImpl });
    await client.listModels();
    const url = new URL(calls[0].url);
    assert.equal(url.pathname, '/api/model');
    assert.equal(url.searchParams.get('location[directory]'), '/work/project');
  });

  it('unwraps `{ location, data }` envelopes for sessions', async () => {
    const session = { id: 'ses_1', projectID: 'p', time: { created: 1, updated: 1 }, title: 'T' };
    const { fetchImpl } = recordingFetch(() => fakeResponse({ location: { directory: '/x' }, data: [session] }));
    const client = new OpenCodeClient({ baseUrl: 'http://h:1', fetchImpl });
    const sessions = await client.listSessions();
    assert.deepEqual(sessions, [session]);
  });

  it('creates sessions with the location in the body, not the query', async () => {
    const { fetchImpl, calls } = recordingFetch(() => fakeResponse({ data: { id: 'ses_new', projectID: 'p', time: { created: 1, updated: 1 } } }));
    const client = new OpenCodeClient({ baseUrl: 'http://h:1', directory: '/default', fetchImpl });
    const session = await client.createSession({ title: 'Hello', agent: 'plan', directory: '/work' });
    assert.equal(session.id, 'ses_new');
    assert.equal(new URL(calls[0].url).searchParams.get('location[directory]'), '/default');
    assert.deepEqual(calls[0].body, { title: 'Hello', agent: 'plan', location: { directory: '/work' } });
  });

  it('sends prompts with delivery steer by default', async () => {
    const { fetchImpl, calls } = recordingFetch(() => fakeResponse({ data: { id: 'msg_1' } }));
    const client = new OpenCodeClient({ baseUrl: 'http://h:1', fetchImpl });
    await client.prompt('ses_1', { text: 'hi', files: [{ uri: '/a.ts', name: 'a.ts' }] });
    assert.equal(calls[0].url, 'http://h:1/api/session/ses_1/prompt');
    assert.deepEqual(calls[0].body, { text: 'hi', files: [{ uri: '/a.ts', name: 'a.ts' }], delivery: 'steer' });
  });

  it('wraps model and agent updates in their named fields', async () => {
    const { fetchImpl, calls } = recordingFetch(() => new Response(null, { status: 204 }));
    const client = new OpenCodeClient({ baseUrl: 'http://h:1', fetchImpl });
    await client.setSessionModel('ses_1', { id: 'm', providerID: 'p' });
    await client.setSessionAgent('ses_1', 'plan');
    assert.deepEqual(calls[0].body, { model: { id: 'm', providerID: 'p' } });
    assert.deepEqual(calls[1].body, { agent: 'plan' });
  });

  it('reads interrupt results', async () => {
    const { fetchImpl } = recordingFetch(() => fakeResponse({ interrupted: true }));
    const client = new OpenCodeClient({ baseUrl: 'http://h:1', fetchImpl });
    assert.equal(await client.interrupt('ses_1'), true);
  });

  it('turns a JSON error body into an OpenCodeError with tag and status', async () => {
    const { fetchImpl } = recordingFetch(() => fakeResponse({ _tag: 'UnauthorizedError', message: 'Authentication required' }, 401));
    const client = new OpenCodeClient({ baseUrl: 'http://h:1', fetchImpl });
    await assert.rejects(
      () => client.listSessions(),
      (error: Error & { status?: number; tag?: string }) => {
        assert.equal(error.status, 401);
        assert.equal(error.tag, 'UnauthorizedError');
        assert.match(error.message, /Unauthorized/);
        return true;
      },
    );
  });

  it('reports a location-scoped 404 with the server message', async () => {
    const { fetchImpl } = recordingFetch(() => fakeResponse({ _tag: 'SessionNotFoundError', message: 'Session not found' }, 404));
    const client = new OpenCodeClient({ baseUrl: 'http://h:1', fetchImpl });
    await assert.rejects(
      () => client.getSession('ses_missing'),
      (error: Error & { status?: number }) => error.status === 404 && /Session not found/.test(error.message),
    );
  });

  it('streams and parses SSE frames split across chunks', async () => {
    const events: ServerEvent[] = [];
    const body = sseStream([
      'data: {"id":"evt_1","type":"server.',
      'connected","data":{}}\n\n',
      ': heartbeat\n\n',
      'data: {"id":"evt_2","type":"session.text.delta","data":{"sessionID":"ses_1","delta":"Hel"}}\n\n',
      'data: {"id":"evt_3","type":"session.text.delta","data":{"sessionID":"ses_1","delta":"lo"}}\n\n',
    ]);
    await readEventStream(body, (event) => events.push(event));
    assert.equal(events.length, 3);
    assert.equal(events[0].type, 'server.connected');
    assert.equal(events[2].data?.delta, 'lo');
  });

  it('skips malformed SSE frames without breaking the stream', () => {
    const events: ServerEvent[] = [];
    dispatchFrame('data: not-json', (event) => events.push(event));
    dispatchFrame('data: {"type":"session.text.delta","data":{}}', (event) => events.push(event));
    dispatchFrame(': comment only', (event) => events.push(event));
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'session.text.delta');
  });

  it('handles CRLF frames', () => {
    const events: ServerEvent[] = [];
    dispatchFrame('data: {"id":"e","type":"user"}\r', (event) => events.push(event));
    assert.equal(events.length, 1);
  });
});
