import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readJsonBody } from '../service/http-body.mjs';

test('JSON body preserves Chinese and emoji even when every byte arrives separately', async () => {
  const expected={rows:[{'DT（s）':12.3,Event:'机器人气缸感应器是否OK! 🔧'}]};
  const bytes=Buffer.from(JSON.stringify(expected));
  const chunks=Array.from(bytes,byte=>Buffer.from([byte]));
  assert.deepEqual(await readJsonBody(Readable.from(chunks)),expected);
});

test('JSON request limit counts bytes, and invalid UTF-8 is rejected', async () => {
  const bytes=Buffer.from(JSON.stringify('中文'));
  await assert.rejects(readJsonBody(Readable.from([bytes]),bytes.length-1),{code:'REQUEST_TOO_LARGE',status:413});
  await assert.rejects(readJsonBody(Readable.from([Buffer.from([34,255,34])])),{code:'INVALID_JSON',status:400});
});
