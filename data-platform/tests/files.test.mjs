import test from 'node:test';
import assert from 'node:assert/strict';
import { validateUpload } from '../files.mjs';

test('validateUpload accepts CSV and strips path components', () => {
  const value = validateUpload('C:\\tmp\\sales.csv', Buffer.from('a,b\n1,2'));
  assert.equal(value.filename, 'sales.csv');
  assert.equal(value.extension, 'csv');
  assert.equal(value.sha256.length, 64);
});

test('validateUpload rejects unsupported and mismatched Excel files', () => {
  assert.throws(() => validateUpload('sales.txt', Buffer.from('x')), { code:'UNSUPPORTED_FILE' });
  assert.throws(() => validateUpload('sales.xlsx', Buffer.from('x')), { code:'INVALID_FILE' });
});
