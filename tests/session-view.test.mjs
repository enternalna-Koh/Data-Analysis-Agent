import test from 'node:test';
import assert from 'node:assert/strict';
import { createAnalysisSessionView } from '../graphic-analysis/dsh-adapter/session-view.mjs';

function fixture() {
  let notify;
  const subscriptions = [];
  const retained = [];
  const sessions = {
    list: {
      subscribe(listener) {
        notify = listener;
        subscriptions.push(listener);
        return () => { if (notify === listener) notify = undefined; };
      },
      getSnapshot: () => ({ ids: ['a', 'b'], byId: { a: { id: 'a' }, b: { id: 'b' } } }),
    },
    retain(id, options) {
      const entry = {
        sessionId: id,
        source: options.source,
        released: false,
        ready: Promise.resolve(),
        release() { this.released = true; },
      };
      retained.push(entry);
      return entry;
    },
    create: options => ({ created: options }),
    refresh: () => 'refreshed',
    scope: id => ({ id }),
    emit() { notify?.(); },
    retained,
    subscriptions,
  };
  return sessions;
}

test('analysis session view owns one retained reference and exposes reactive selection', () => {
  const sessions = fixture();
  const view = createAnalysisSessionView(sessions);
  const snapshots = [];
  const unsubscribe = view.list.subscribe(() => snapshots.push(view.list.getSnapshot()));

  assert.deepEqual(view.list.getSnapshot(), {
    ids: ['a', 'b'], byId: { a: { id: 'a' }, b: { id: 'b' } }, current: undefined,
  });
  view.open('a');
  assert.equal(view.reference.sessionId, 'a');
  assert.equal(view.reference.source, 'analysisWorkbench');
  assert.equal(view.list.getSnapshot().current, 'a');
  assert.equal(sessions.retained.length, 1);
  view.open('a');
  assert.equal(sessions.retained.length, 1, 'opening the selected session must not retain it twice');

  view.open('b');
  assert.equal(view.reference.sessionId, 'b');
  assert.equal(sessions.retained[0].released, true);
  assert.equal(sessions.retained[1].released, false);
  sessions.emit();
  assert.ok(snapshots.length >= 3);

  view.clear();
  assert.equal(view.reference, undefined);
  assert.equal(sessions.retained[1].released, true);
  unsubscribe();
  view.dispose();
  assert.equal(sessions.subscriptions.length, 1);
});

test('analysis session view forwards native session controller methods', () => {
  const sessions = fixture();
  const view = createAnalysisSessionView(sessions);
  assert.deepEqual(view.create({ agentPreset: 'data-analyst' }), { created: { agentPreset: 'data-analyst' } });
  assert.equal(view.refresh(), 'refreshed');
  assert.deepEqual(view.scope('a'), { id: 'a' });
  view.dispose();
});
