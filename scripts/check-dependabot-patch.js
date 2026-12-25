'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const allowlist = new Set(['dotenv', 'uuid']);
const stableVersion = /^(\d+)\.(\d+)\.(\d+)$/;

function readJson(directory, file) {
  return JSON.parse(readFileSync(path.join(directory, file), 'utf8'));
}

function isPatchIncrease(previous, next) {
  const before = stableVersion.exec(previous);
  const after = stableVersion.exec(next);
  return before && after && before[1] === after[1] && before[2] === after[2] &&
    Number(after[3]) > Number(before[3]);
}

try {
  const candidate = process.argv[2];
  const base = path.resolve(__dirname, '..');
  const { dependencies: previousDeps, ...previousManifest } = readJson(base, 'package.json');
  const { dependencies: nextDeps, ...nextManifest } = readJson(candidate, 'package.json');
  const previousLock = readJson(base, 'package-lock.json');
  const nextLock = readJson(candidate, 'package-lock.json');

  assert.deepEqual(previousManifest, nextManifest, 'Unexpected manifest change');
  assert.deepEqual(Object.keys(previousDeps).sort(), Object.keys(nextDeps).sort(), 'The direct dependency list changed');
  assert.deepEqual(nextLock.packages[''].dependencies, nextDeps, 'The lockfile does not match the manifest');

  const patches = [];
  for (const name of Object.keys(previousDeps)) {
    const previousVersion = previousLock.packages[`node_modules/${name}`].version;
    const nextVersion = nextLock.packages[`node_modules/${name}`].version;
    if (previousVersion === nextVersion && previousDeps[name] === nextDeps[name]) continue;

    assert(allowlist.has(name) && isPatchIncrease(previousVersion, nextVersion), `Not an allowlisted patch: ${name}`);
    assert(nextDeps[name] === previousDeps[name] || nextDeps[name] === `^${nextVersion}`, `Unexpected dependency range: ${name}`);
    patches.push(name);
  }

  assert(patches.length > 0, 'No allowlisted patches found');
  console.log(`Verified patch updates: ${patches.join(', ')}`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
