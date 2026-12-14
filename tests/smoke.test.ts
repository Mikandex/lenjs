import assert from 'node:assert/strict';
import test from 'node:test';
import { hello } from '../src/index.js';

test('the package can be imported and called', () => {
  assert.equal(hello('Ada'), 'Welcome to LenJS, Ada!');
});
