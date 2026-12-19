'use strict';

const SUPPORTED_NODE_RANGE = '>=22.13.0 <23 || >=24.0.0 <25 || >=26.15.1 <27';

function isSupportedNodeVersion(version) {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(version));
  if (!parts) return false;
  const major = Number(parts[1]);
  const minor = Number(parts[2]);
  const patch = Number(parts[3]);
  return (
    (major === 22 && minor >= 13) ||
    major === 24 ||
    (major === 26 && (minor > 15 || (minor === 15 && patch >= 1)))
  );
}

function assertSupportedNode(version = process.versions.node) {
  if (isSupportedNodeVersion(version)) return;
  const match = /^v?26\.(\d+)\.(\d+)$/.exec(String(version));
  const vulnerable =
    match &&
    (Number(match[1]) < 15 ||
      (Number(match[1]) === 15 && Number(match[2]) === 0));
  const message = [
    `lenapijs cannot run on Node.js ${version}.`,
    vulnerable
      ? 'This Node.js 26 release is vulnerable to CVE-2026-143945 (JSON.parse memory corruption).'
      : 'This Node.js release is outside the supported runtime versions.',
    'Supported: Node.js 22.13+ (22.x), 24.x, or 26.15.1+ (26.x). Prereleases are not supported.',
    'Upgrade Node.js, then run npm install lenapijs again.',
    'Advisory: https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability',
  ].join('\n');
  const error = new Error(message);
  error.code = 'ERR_LENAPIJS_NODE_VERSION';
  throw error;
}

module.exports = {
  SUPPORTED_NODE_RANGE,
  isSupportedNodeVersion,
  assertSupportedNode,
};

if (require.main === module) {
  try {
    assertSupportedNode();
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}
