import { copyFileSync, mkdirSync, existsSync, chmodSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const source = dirname(require.resolve('swagger-ui-dist/package.json'));
const destination = new URL('../dist/swagger-ui/', import.meta.url);
mkdirSync(destination, { recursive: true });
for (const name of [
  'swagger-ui.css',
  'swagger-ui-bundle.js',
  'LICENSE',
  'NOTICE',
]) {
  const file = join(source, name);
  if (existsSync(file)) copyFileSync(file, new URL(name, destination));
  else if (name !== 'NOTICE')
    throw new Error(`Missing Swagger UI asset: ${name}`);
}

const redoc = dirname(require.resolve('redoc/package.json'));
copyFileSync(
  join(redoc, 'bundles/redoc.standalone.js'),
  new URL('redoc.standalone.js', destination),
);
copyFileSync(join(redoc, 'LICENSE'), new URL('REDOC-LICENSE', destination));
copyFileSync(
  new URL('../src/db/sqlite-worker.mjs', import.meta.url),
  new URL('../dist/db/sqlite-worker.mjs', import.meta.url),
);

chmodSync(new URL('../dist/cli.js', import.meta.url), 0o755);
