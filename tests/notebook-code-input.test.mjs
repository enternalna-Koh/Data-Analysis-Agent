import test from 'node:test';
import assert from 'node:assert/strict';
import {hasExecutableSource} from '../briefer-integration/native-ui/code-input.mjs';
test('native SQL template and comments do not auto-run when leaving setup controls',()=>{
  assert.equal(hasExecutableSource('-- No data sources connected. Please add one\n-- Alternatively, upload files.','SQL'),false);
  assert.equal(hasExecutableSource(' \n /* explanation */ \n -- second comment\n','SQL'),false);
  assert.equal(hasExecutableSource('/* still writing a comment','SQL'),false);
  assert.equal(hasExecutableSource('# explanation\n  # second comment','PYTHON'),false);
  assert.equal(hasExecutableSource('  ','PYTHON'),false);
});
test('actual code after comments and quoted comment markers remain executable',()=>{
  assert.equal(hasExecutableSource('-- source\nSELECT 1','SQL'),true);
  assert.equal(hasExecutableSource('/* source */ SELECT \'-- literal\'','SQL'),true);
  assert.equal(hasExecutableSource('# source\nprint("# literal")','PYTHON'),true);
  assert.equal(hasExecutableSource('"# docstring"','PYTHON'),true);
});
