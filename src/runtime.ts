import { createRequire } from 'node:module';

const { assertSupportedNode } = createRequire(import.meta.url)(
  '../scripts/check-node.cjs',
) as { assertSupportedNode: () => void };

assertSupportedNode();
