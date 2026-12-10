// The Docker image, its ignore list, the release trigger and the version check each name the app's source files
// by hand. A module the app imports that one of them leaves out breaks the image build, or a release.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dir, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
// The local modules main.js loads, directly or through others.
function modules(file = 'main.js', seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const [, dep] of read(file).matchAll(/(?:from|import)\s*\(?\s*'\.\/([\w-]+\.js)'/g)) modules(dep, seen);
  return seen;
}

test('every module the app imports is in the image, the release trigger and the version check', () => {
  const files = [...modules()];
  assert.ok(files.includes('admin.js') && files.includes('demo-idp.js'), files.join(' '));
  const copy = read('Dockerfile').match(/^COPY package\.json (.+) \.\/$/m)?.[1].split(' ') || [];
  const ignore = read('.dockerignore'), release = read('.github/workflows/release.yml'), versions = read('.github/scripts/changelog.mjs');
  for (const f of files) {
    assert.ok(copy.includes(f), `Dockerfile COPY leaves out ${f}`);
    assert.ok(ignore.includes(`\n!${f}\n`), `.dockerignore leaves out ${f}`);
    assert.ok(release.includes(`- '${f}'`), `release.yml paths leave out ${f}`);
    assert.ok(versions.includes(`'${f}'`), `changelog.mjs APP_FILES leaves out ${f}`);
  }
});
