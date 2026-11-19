const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));

/**
 * The host's Yjs value is authoritative, not a props snapshot from an earlier
 * React render. Read it again before importing a chart into the editor.
 * No historical-value blacklist: a genuine remote edit/undo must still apply.
 */
export function createNotebookSpecChannel(initialSpec, { readSpec, writeSpec } = {}) {
  let current = clone(initialSpec);
  const read = () => clone(typeof readSpec === 'function' ? readSpec() : current);
  return {
    read,
    receive(incoming) {
      current = typeof readSpec === 'function' ? read() : clone(incoming);
      return clone(current);
    },
    publish(next) {
      current = clone(next);
      writeSpec?.(clone(current));
      current = read();
      return clone(current);
    },
  };
}

export function synchronizeNotebookEditor(bridge, spec) {
  if (!bridge || !spec?.histories?.length) return false;
  const snapshot = bridge.snapshot();
  if (JSON.stringify(snapshot.histories) === JSON.stringify(spec.histories) && snapshot.chartId === spec.chartId) return false;
  bridge.load(spec.histories, spec.chartId);
  return true;
}
