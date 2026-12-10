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

test('every file the app imports from public/ gets past .dockerignore', () => {
  const ignore = read('.dockerignore').split('\n').filter(l => l.startsWith('!public/')).map(l => l.slice(1));
  const glob = p => new RegExp('^' + p.replace(/[.]/g, '\\.').replace(/\*/g, '[^/]*') + '$');
  const imported = new Set();
  for (const f of modules()) for (const [, dep] of read(f).matchAll(/from\s*'\.\/(public\/[^']+)'/g)) imported.add(dep);
  assert.ok(imported.has('public/vendor/react.production.min.js'), [...imported].join(' '));
  for (const f of imported) assert.ok(ignore.some(p => glob(p).test(f)), `.dockerignore leaves out ${f}`);
});

test('deploy files pull the image of the console version, and release.yml publishes that tag', async () => {
  const { IMAGE, RELEASES } = await import('../config.js');
  const { version } = JSON.parse(read('package.json'));
  assert.equal(IMAGE, `ghcr.io/paloaltonetworks/ai-user-portal:v${version}`);
  assert.ok(RELEASES.startsWith('https://github.com/PaloAltoNetworks/ai-user-portal/'), RELEASES);
  const release = read('.github/workflows/release.yml');
  // VERSION is the release tag: v and the package.json version.
  assert.ok(release.includes('version="v$(bun -e'), 'release.yml VERSION is v<version>');
  assert.ok(release.includes('${{ env.IMAGE }}:${{ env.VERSION }}') && release.includes('${{ env.IMAGE }}:latest'));
});

test('workflow actions are pinned by commit SHA and base images by digest', () => {
  for (const wf of fs.readdirSync(path.join(root, '.github/workflows'))) {
    for (const [line, ref] of read(`.github/workflows/${wf}`).matchAll(/uses:\s*(\S+)/g)) {
      assert.match(ref, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${wf}: ${line}`);
    }
  }
  const froms = [...read('Dockerfile').matchAll(/^FROM\s+(\S+)/gm)].map(m => m[1]);
  assert.ok(froms.length >= 2, froms.join(' '));
  for (const f of froms) assert.match(f, /^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/, f);
});
