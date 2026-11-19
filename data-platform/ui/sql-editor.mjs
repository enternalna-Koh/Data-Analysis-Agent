import { EditorState, Compartment, Transaction } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, placeholder } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, indentOnInput, syntaxHighlighting, defaultHighlightStyle } from '@codemirror/language';
import { sql, PostgreSQL, SQLDialect } from '@codemirror/lang-sql';
import { styleTags, tags } from '@lezer/highlight';
import css from './sql-editor.css';

const SnowflakeSQL = SQLDialect.define({
  keywords: `${PostgreSQL.spec.keywords} qualify ilike rlike pivot unpivot sample tablesample lateral flatten`,
  types: `${PostgreSQL.spec.types} variant object array timestamp_ntz timestamp_ltz timestamp_tz`,
  doubleDollarQuotedStrings: true,
}).configureLanguage({ props: [styleTags({ QuotedIdentifier: tags.variableName })] });

/** Owns the CodeMirror view; the surrounding React page owns the query text. */
export function mountSqlEditor(container, { text = '', provider, readOnly = false, onChange, onRun, onPosition }) {
  const writable = new Compartment();
  let replacing = false;
  const position = state => {
    const head = state.selection.main.head, line = state.doc.lineAt(head);
    onPosition?.({ line: line.number, column: head - line.from + 1 });
  };
  const view = new EditorView({ parent: container, state: EditorState.create({ doc: text, extensions: [
    lineNumbers(), highlightActiveLineGutter(), highlightActiveLine(), history(), bracketMatching(), indentOnInput(),
    sql({ dialect: provider === 'snowflake' ? SnowflakeSQL : PostgreSQL, upperCaseKeywords: true }),
    syntaxHighlighting(defaultHighlightStyle),
    placeholder('SELECT *\nFROM "schema"."table"\nLIMIT 100'),
    keymap.of([{ key: 'Mod-Enter', run: () => { if (!view.state.readOnly) onRun?.(); return true; } }, ...defaultKeymap, ...historyKeymap, indentWithTab]),
    writable.of(EditorState.readOnly.of(readOnly)),
    EditorView.contentAttributes.of(view => ({ 'aria-label': 'SQL 查询语句', 'aria-readonly': String(view.state.readOnly), spellcheck: 'false', autocapitalize: 'off' })),
    EditorState.transactionFilter.of(transaction => transaction.docChanged && transaction.newDoc.length > 50000 ? [] : transaction),
    EditorView.theme({
      '&': { height: '220px', backgroundColor: 'var(--ds-bg, #fff)', color: 'var(--ds-fg, #27272a)', fontSize: '13px' },
      '&.cm-focused': { outline: 'none' },
      '.cm-scroller': { overflow: 'auto', fontFamily: 'ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace', lineHeight: '1.75' },
      '.cm-content': { padding: '12px 0', caretColor: 'var(--ds-fg, #27272a)' },
      '.cm-line': { padding: '0 12px' },
      '.cm-gutters': { backgroundColor: 'var(--ds-hover, #f6f6f7)', color: 'var(--ds-muted, #71717a)', borderRight: '1px solid var(--ds-border, #e5e7eb)' },
      '.cm-lineNumbers .cm-gutterElement': { minWidth: '42px', padding: '0 10px 0 8px' },
      '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'color-mix(in srgb, var(--ds-accent, #2563eb) 6%, transparent)' },
      '.cm-cursor': { borderLeftColor: 'var(--ds-fg, #27272a)' },
      '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: '#c8dcff' },
      '.cm-placeholder': { color: 'var(--ds-muted, #71717a)' },
      '.cm-matchingBracket': { backgroundColor: '#dce8f8', outline: '1px solid #a9c2e7' },
      '@media (max-width: 550px)': { '&': { height: '180px' } },
    }),
    EditorView.updateListener.of(update => {
      if (update.docChanged && !replacing) onChange?.(update.state.doc.toString());
      if (update.docChanged || update.selectionSet) position(update.state);
    }),
  ] }) });
  return {
    replace(value) {
      // React echoes of editor changes must not replace the document or move its caret.
      if (view.state.doc.toString() === value) return;
      replacing = true;
      try {
        const selection = view.state.selection.main;
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value }, selection: { anchor: Math.min(selection.anchor, value.length), head: Math.min(selection.head, value.length) }, annotations: Transaction.addToHistory.of(false) });
      } finally { replacing = false; }
    },
    readOnly(value) { view.dispatch({ effects: writable.reconfigure(EditorState.readOnly.of(value)) }); },
    focus() { view.focus(); },
    dispose() { view.destroy(); },
  };
}

export function createSqlEditor(React) {
  const { createElement: h, useEffect, useRef, useState } = React;
  return function SqlEditor({ value, onChange, onRun, provider, readOnly = false, autoFocus = false }) {
    const container = useRef(null), editor = useRef(null), latest = useRef(null);
    const [position, setPosition] = useState({ line: 1, column: 1 });
    latest.current = { onChange, onRun };
    useEffect(() => {
      const handle = mountSqlEditor(container.current, { text: value, provider, readOnly, onChange: value => latest.current.onChange(value), onRun: () => latest.current.onRun(), onPosition: setPosition });
      editor.current = handle;
      // The enclosing native dialog opens in its effect, after this child effect.
      const focusFrame = autoFocus ? requestAnimationFrame(() => handle.focus()) : null;
      return () => { if (focusFrame != null) cancelAnimationFrame(focusFrame); handle.dispose(); editor.current = null; };
    }, []);
    useEffect(() => { editor.current?.replace(value); }, [value]);
    useEffect(() => { editor.current?.readOnly(readOnly); }, [readOnly]);
    return h('div', { className: 'ds-sql-editor', 'data-readonly': readOnly ? 'true' : undefined }, h('style', null, css),
      h('div', { ref: container, className: 'ds-sql-editor-content' }),
      h('div', { className: 'ds-sql-editor-status', 'aria-hidden': true }, h('span', null, provider === 'snowflake' ? 'SQL · Snowflake' : 'SQL · PostgreSQL'), h('span', null, readOnly ? '执行中 · 只读' : `第 ${position.line} 行，第 ${position.column} 列`)));
  };
}
