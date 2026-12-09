import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { appendUserMessage, applyEvent, emptyState, historyToState, messageToView, renderToolContent, SessionState } from './eventReducer';
import type { SessionMessage } from './types';

const SESSION = 'ses_test';

function event(type: string, data: Record<string, unknown>): { type: string; data: Record<string, unknown> } {
  return { type, data: { sessionID: SESSION, ...data } };
}

/** Feeds a realistic v2 event sequence (captured from a live server). */
function runSequence(): SessionState {
  let state = emptyState();
  state = applyEvent(state, SESSION, { type: 'session.execution.started', data: { sessionID: SESSION } });
  state = applyEvent(state, SESSION, event('session.step.started', { assistantMessageID: 'msg_a1', agent: 'build' }));
  state = applyEvent(state, SESSION, event('session.text.started', { assistantMessageID: 'msg_a1', ordinal: 0 }));
  state = applyEvent(state, SESSION, event('session.text.delta', { assistantMessageID: 'msg_a1', delta: 'Hello' }));
  state = applyEvent(state, SESSION, event('session.text.delta', { assistantMessageID: 'msg_a1', delta: ' there' }));
  state = applyEvent(state, SESSION, event('session.text.ended', { assistantMessageID: 'msg_a1', text: 'Hello there, friend.' }));
  state = applyEvent(state, SESSION, event('session.step.ended', { assistantMessageID: 'msg_a1', finish: 'stop' }));
  state = applyEvent(state, SESSION, event('session.execution.succeeded', {}));
  return state;
}

describe('eventReducer', () => {
  it('assembles streamed assistant text', () => {
    const state = runSequence();
    assert.equal(state.messages.length, 1);
    assert.equal(state.messages[0].role, 'assistant');
    assert.equal(state.messages[0].text, 'Hello there, friend.');
    assert.equal(state.status, 'idle');
    assert.equal(state.messages[0].streaming, false);
  });

  it('marks the session running while the execution is in flight', () => {
    let state = emptyState();
    state = applyEvent(state, SESSION, { type: 'session.execution.started', data: { sessionID: SESSION } });
    assert.equal(state.status, 'running');
  });

  it('tracks tool lifecycle through streaming → running → completed', () => {
    let state = emptyState();
    state = applyEvent(state, SESSION, event('session.step.started', { assistantMessageID: 'msg_a1' }));
    state = applyEvent(state, SESSION, event('session.tool.input.started', { assistantMessageID: 'msg_a1', id: 'call_1', name: 'shell' }));
    assert.equal(state.messages[0].tools[0].status, 'streaming');

    state = applyEvent(state, SESSION, event('session.tool.called', { assistantMessageID: 'msg_a1', id: 'call_1', input: { command: 'echo hi' } }));
    assert.equal(state.messages[0].tools[0].status, 'running');
    assert.deepEqual(state.messages[0].tools[0].input, { command: 'echo hi' });

    state = applyEvent(
      state,
      SESSION,
      event('session.tool.success', { assistantMessageID: 'msg_a1', id: 'call_1', content: [{ type: 'text', text: 'hi\n' }], metadata: { exit: 0 } }),
    );
    const tool = state.messages[0].tools[0];
    assert.equal(tool.status, 'completed');
    assert.equal(tool.name, 'shell');
    assert.equal(tool.output, 'hi\n');
    assert.deepEqual(tool.input, { command: 'echo hi' });
  });

  it('captures tool failures separately from the answer', () => {
    let state = emptyState();
    state = applyEvent(state, SESSION, event('session.step.started', { assistantMessageID: 'msg_a1' }));
    state = applyEvent(state, SESSION, event('session.tool.called', { assistantMessageID: 'msg_a1', id: 'call_1', input: { path: 'nope' } }));
    state = applyEvent(state, SESSION, event('session.tool.error', { assistantMessageID: 'msg_a1', id: 'call_1', error: { message: 'ENOENT' } }));
    assert.equal(state.messages[0].tools[0].status, 'error');
    assert.equal(state.messages[0].tools[0].error, 'ENOENT');
    assert.equal(state.messages[0].text, '');
  });

  it('surfaces assistant errors from the step', () => {
    let state = emptyState();
    state = applyEvent(state, SESSION, event('session.step.started', { assistantMessageID: 'msg_a1' }));
    state = applyEvent(state, SESSION, event('session.execution.failed', { error: { message: 'boom' } }));
    assert.equal(state.status, 'idle');
  });

  it('ignores events for other sessions', () => {
    const initial = emptyState();
    const next = applyEvent(initial, SESSION, { type: 'session.execution.started', data: { sessionID: 'ses_other' } });
    assert.equal(next, initial);
  });

  it('ignores events without a payload it understands', () => {
    const initial = emptyState();
    assert.equal(applyEvent(initial, SESSION, { type: 'session.text.delta', data: { sessionID: SESSION } }), initial);
    assert.equal(applyEvent(initial, SESSION, { type: 'project.updated', data: {} }), initial);
    assert.equal(applyEvent(initial, SESSION, event('session.mystery', {})), initial);
  });

  it('drops the local echo once the server event arrives under the same id', () => {
    let state = appendUserMessage(emptyState(), 'local-1', 'hello');
    state = appendUserMessage(state, 'local-1', 'hello');
    assert.equal(state.messages.length, 1);
  });

  it('settles streaming messages when the execution ends', () => {
    const state = runSequence();
    assert.equal(state.messages.every((message) => !message.streaming), true);
  });
});

describe('historyToState', () => {
  const messages: SessionMessage[] = [
    { id: 'msg_u', type: 'user', time: { created: 1 }, text: 'List the files' },
    {
      id: 'msg_a',
      type: 'assistant',
      time: { created: 2, completed: 3 },
      content: [
        { type: 'text', text: 'Running ls.' },
        { type: 'tool', id: 'call_1', name: 'shell', state: { status: 'completed', input: { command: 'ls' }, content: [{ type: 'text', text: 'a.ts\nb.ts' }] } },
      ],
    },
    { id: 'msg_idle', type: 'idle', outcome: 'succeeded' },
  ];

  it('maps a persisted transcript to the view model', () => {
    const state = historyToState(messages);
    assert.equal(state.messages.length, 2);
    assert.equal(state.messages[0].role, 'user');
    assert.equal(state.messages[1].text, 'Running ls.');
    assert.equal(state.messages[1].tools[0].status, 'completed');
    assert.equal(state.messages[1].tools[0].output, 'a.ts\nb.ts');
    assert.equal(state.status, 'idle');
  });

  it('never leaves a reloaded transcript in the streaming state', () => {
    const interrupted: SessionMessage[] = [{ id: 'msg_a', type: 'assistant', time: { created: 2 }, content: [{ type: 'text', text: 'partial' }] }];
    const state = historyToState(interrupted);
    assert.equal(state.messages[0].streaming, false);
  });

  it('skips messages without renderable content', () => {
    assert.equal(messageToView({ id: 'x', type: 'idle' } as SessionMessage), undefined);
    assert.equal(messageToView({ id: 'y', type: 'synthetic', text: '' } as SessionMessage), undefined);
  });

  it('renders tool content from text parts only', () => {
    assert.equal(renderToolContent(undefined), undefined);
    assert.equal(renderToolContent([]), undefined);
    assert.equal(renderToolContent([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\nb');
    assert.equal(renderToolContent([{ type: 'image' }]), undefined);
  });
});
