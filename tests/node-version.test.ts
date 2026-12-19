import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const { isSupportedNodeVersion, assertSupportedNode, SUPPORTED_NODE_RANGE } =
  createRequire(import.meta.url)('../scripts/check-node.cjs');

test('Node runtime policy accepts supported stable versions and rejects vulnerable boundaries', () => {
  for (const version of [
    '22.13.0',
    '22.24.0',
    '24.0.0',
    '24.24.0',
    '26.15.1',
    '26.16.0',
  ]) {
    assert.equal(isSupportedNodeVersion(version), true, version);
    assert.doesNotThrow(() => assertSupportedNode(version));
  }
  for (const version of [
    '20.20.0',
    '22.12.0',
    '23.0.0',
    '25.0.0',
    '26.0.0',
    '26.14.9',
    '26.15.0',
    '27.0.0',
    '26.15.1-rc.1',
    'invalid',
  ]) {
    assert.equal(isSupportedNodeVersion(version), false, version);
    assert.throws(() => assertSupportedNode(version), {
      code: 'ERR_LENAPIJS_NODE_VERSION',
    });
  }
  assert.throws(() => assertSupportedNode('26.15.0'), /CVE-2026-143945/);
  assert.throws(
    () => assertSupportedNode('26.15.1-rc.1'),
    /outside the supported/,
  );
  const manifest = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  assert.equal(manifest.engines.node, SUPPORTED_NODE_RANGE);
});
