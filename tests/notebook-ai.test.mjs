import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  NotebookAIService,
  buildNotebookAIPrompt,
  parseOpenAISseChunk,
  stripCodeFences,
} from '../briefer-integration/service/notebook-ai.mjs';
import { createBrieferHttp } from '../briefer-integration/service/http.mjs';

function invokeBrieferHttp(handler, { method, url, body, authorized = true }) {
  return new Promise(resolve => {
    const raw = body !== undefined ? JSON.stringify(body) : '';
    const req = Readable.from(raw ? [Buffer.from(raw)] : []);
    req.method = method;
    req.url = url;
    req.headers = {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(authorized ? { 'x-auth-ok': '1' } : {}),
    };

    const chunks = [];
    let statusCode = 200;
    const responseHeaders = {};
    const listeners = {};
    const res = {
      headersSent: false,
      writableEnded: false,
      writableFinished: false,
      destroyed: false,
      writeHead(status, hdrs = {}) {
        statusCode = status;
        res.headersSent = true;
        Object.assign(responseHeaders, hdrs);
      },
      write(chunk) {
        chunks.push(Buffer.from(chunk));
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.from(chunk));
        res.writableFinished = true;
        res.writableEnded = true;
        for (const fn of listeners.close || []) fn();
        resolve({ status: statusCode, headers: responseHeaders, text: Buffer.concat(chunks).toString('utf8') });
      },
      on(event, fn) {
        (listeners[event] ??= []).push(fn);
      },
      off(event, fn) {
        listeners[event] = (listeners[event] || []).filter(f => f !== fn);
      },
    };
    void handler.handle(req, res);
  });
}

test('stripCodeFences, SSE parser, and prompt builders cover all 4 SQL/Python tasks', () => {
  assert.equal(stripCodeFences('SELECT 1;'), 'SELECT 1;');
  assert.equal(stripCodeFences('```sql\nSELECT 1;\n```'), 'SELECT 1;');
  assert.equal(stripCodeFences('```python\nprint(1)\n'), 'print(1)');
  assert.equal(stripCodeFences('```python'), '');

  assert.equal(parseOpenAISseChunk('data: {"choices":[{"delta":{"content":"SELECT "}}]}').delta, 'SELECT ');
  assert.equal(parseOpenAISseChunk('data: [DONE]').done, true);
  assert.throws(() => parseOpenAISseChunk('data: {"error":{"message":"rate limit"}}'), /rate limit/);

  const editSql = buildNotebookAIPrompt({
    kind: 'edit-sql',
    source: 'SELECT * FROM artist',
    instructions: 'Add LIMIT 5',
    dialect: 'postgresql',
    dataSourceName: 'Chinook',
  });
  assert.match(editSql.system, /postgresql SQL/);
  assert.match(editSql.user, /Chinook/);
  assert.match(editSql.user, /Add LIMIT 5/);

  const fixPy = buildNotebookAIPrompt({
    kind: 'fix-python',
    source: 'df.head(',
    error: { ename: 'SyntaxError', evalue: 'was never closed', traceback: ['line 1'] },
    dataframes: [{ name: 'sales', columns: [{ name: 'amount', type: 'float64' }] }],
  });
  assert.match(fixPy.user, /sales: amount \(float64\)/);
  assert.match(fixPy.user, /SyntaxError: was never closed/);
  assert.throws(() => buildNotebookAIPrompt({ kind: 'fix-sql', source: 'SELECT 1' }), { code: 'MISSING_ERROR_CONTEXT' });
});

test('NotebookAIService supports custom OpenAI SSE/JSON endpoints, secret redaction, 0600 mode, DSH auto-fallback, and HTTP NDJSON', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'daa-notebook-ai-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const seenAuth = [];
  const server = http.createServer(async (req, res) => {
    seenAuth.push({ url: req.url, auth: req.headers.authorization });
    if (req.url === '/v1/models' || req.url === '/v1/alt/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-coder' }, { id: 'json-coder' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.model === 'empty-coder') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('data: [DONE]\n\n');
        return;
      }
      if (body.model === 'json-coder') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '```python\nfixed = 42\nprint(fixed)\n```' } }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"```sql\\n"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"SELECT * FROM album "}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"LIMIT 5\\n```"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const mockBase = `http://127.0.0.1:${server.address().port}/v1`;

  let configuredProviders = { 'deepseek-official': false, openai: true };
  let dshStreamCalls = 0;
  const mockLlmHost = {
    getLlm: () => ({
      listProviders: () => [
        { id: 'deepseek-official', name: 'DeepSeek' },
        ...(configuredProviders.openai ? [{ id: 'openai', name: 'OpenAI' }] : []),
      ],
      async listModels(p) {
        return p === 'openai' ? [{ id: 'gpt-4o', name: 'GPT-4o' }] : [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }];
      },
      async *stream(opts) {
        dshStreamCalls++;
        yield { type: 'text-delta', index: 0, text: `SELECT 1 -- via ${opts.provider}/${opts.model}` };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    }),
    getCredentials: () => ({
      async describe(ref) {
        if (ref === 'DEEPSEEK_API_KEY') return { configured: configuredProviders['deepseek-official'] };
        if (ref === 'OPENAI_API_KEY') return { configured: configuredProviders.openai };
        return { configured: false };
      },
    }),
    getDefaultModel: () => ({ currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) }),
    getSettings: () => ({
      describe: () => [
        { ns: 'llm-deepseek', value: { apiKeyEnv: 'DEEPSEEK_API_KEY' } },
        { ns: 'llm-pi-ai', value: { providers: configuredProviders.openai ? { openai: { apiKeyEnv: 'OPENAI_API_KEY' } } : {} } },
      ],
    }),
  };

  const configPath = join(dir, 'notebook-ai.json');
  const ai = new NotebookAIService({ configPath, llmHost: mockLlmHost });
  await ai.initialize();

  // Default DSH mode falls back automatically from unconfigured deepseek-official to configured openai.
  const initialCfg = await ai.publicConfig();
  assert.equal(initialCfg.available, true);
  assert.equal(initialCfg.resolvedProvider, 'openai');

  const dshStreamed = await ai.streamEdit({
    kind: 'edit-sql',
    source: 'SELECT 0',
    instructions: 'Fix it',
    dialect: 'DuckDB',
  });
  assert.equal(dshStreamed, 'SELECT 1 -- via openai/gpt-4o');
  assert.equal(dshStreamCalls, 1);

  // Switch to custom-openai mode via HTTP API and verify secret redaction + 0600 file permissions.
  const handler = createBrieferHttp({
    service: { notebookAi: ai },
    reject: req => (req.headers['x-auth-ok'] ? 0 : 401),
    assets: dir,
  });

  const unauth = await invokeBrieferHttp(handler, { method: 'GET', url: '/api/briefer/v1/ai/config', authorized: false });
  assert.equal(unauth.status, 401);

  const secret = 'sk-notebook-custom-secret-777';
  const putRes = await invokeBrieferHttp(handler, {
    method: 'PUT',
    url: '/api/briefer/v1/ai/config',
    body: { mode: 'custom-openai', baseURL: mockBase, apiKey: secret, model: 'mock-coder' },
  });
  assert.equal(putRes.status, 200);
  assert.doesNotMatch(putRes.text, /sk-notebook-custom-secret-777/);
  assert.equal(JSON.parse(putRes.text).value.hasApiKey, true);
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);

  // Streaming NDJSON edit over HTTP strips code fences progressively and finishes with done event.
  const editRes = await invokeBrieferHttp(handler, {
    method: 'POST',
    url: '/api/briefer/v1/ai/edit',
    body: { kind: 'fix-sql', source: 'SELECT * FROM albums', error: { message: 'no such table: albums' }, dialect: 'DuckDB' },
  });
  assert.equal(editRes.status, 200);
  const events = editRes.text.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).text, 'SELECT * FROM album LIMIT 5');
  assert.equal(seenAuth.at(-1).auth, `Bearer ${secret}`);

  // Changing baseURL without sending a new apiKey must NOT leak the old apiKey.
  await ai.discoverModels({ baseURL: `${mockBase}/alt` });
  assert.equal(seenAuth.at(-1).auth, undefined);

  // Test connection + JSON fallback response + empty [DONE] error check.
  const testRes = await invokeBrieferHttp(handler, {
    method: 'POST',
    url: '/api/briefer/v1/ai/test',
    body: { mode: 'custom-openai', baseURL: mockBase, model: 'json-coder' },
  });
  assert.equal(testRes.status, 200);
  assert.equal(JSON.parse(testRes.text).value.ok, true);

  await assert.rejects(
    () => ai.testConnection({ mode: 'custom-openai', baseURL: mockBase, model: 'empty-coder' }),
    { code: 'EMPTY_AI_RESPONSE' }
  );

  handler.dispose();

  // Changing stored baseURL without new apiKey drops old stored key.
  const changedBase = await ai.updateConfig({ mode: 'custom-openai', baseURL: `${mockBase}/v2`, model: 'mock-coder' });
  assert.equal(changedBase.hasApiKey, false);

  // Reloading from disk preserves non-secret config safely.
  const reloaded = new NotebookAIService({ configPath, llmHost: mockLlmHost });
  await reloaded.initialize();
  assert.equal((await reloaded.publicConfig()).baseURL, `${mockBase}/v2`);
});
