// The patch release dependencies.yml writes for a pull request that updates base images.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { depsRelease, releases, day } from '../.github/scripts/changelog.mjs';

const md = '# Changelog\n\n## 1.19.0 · 10 December 2026\n\nSomething.\n\n- **A thing.** Done.\n';

test('a base image update gets the next patch version and its own section on top', () => {
  const r = depsRelease(md, '1.19.0', [
    { dependencyName: 'alpine', prevVersion: '3.22', newVersion: '3.23' },
    { dependencyName: 'oven/bun', prevVersion: '1.4-alpine', newVersion: '1.4-alpine' },
    { dependencyName: 'node', prevVersion: 'sha256:aa', newVersion: 'sha256:bb' },
  ], '17 December 2026');
  assert.equal(r.version, '1.19.1');
  const [top, prev] = releases(r.md);
  assert.deepEqual([top.version, top.date, prev.version], ['1.19.1', '17 December 2026', '1.19.0']);
  assert.equal(top.body, 'Newer base images for the container image.\n\n- **alpine** from 3.22 to 3.23.\n- **oven/bun**: a newer build of the same tag.\n- **node**: a newer build of the same tag.');
  assert.ok(r.md.startsWith('# Changelog\n\n## 1.19.1 ·') && r.md.endsWith(md.slice('# Changelog\n\n'.length)));
});

test('names and versions from Dependabot are written as plain text', () => {
  const { md: out } = depsRelease(md, '2.0.9', [{ dependencyName: 'x`<img src=x>**', prevVersion: '1 [a](javascript:1)', newVersion: '2' }], day(new Date(Date.UTC(2026, 0, 5))));
  const [top] = releases(out);
  assert.equal(top.version, '2.0.10');
  assert.equal(top.date, '5 January 2026');
  assert.ok(!/[`<>*\[\]()]/.test(top.body.replace(/\*\*[\w./:@+-]+\*\*/g, '')), top.body);
});

test('no dependency details still makes a valid section', () => {
  const [top] = releases(depsRelease(md, '1.19.0', [], '1 May 2027').md);
  assert.equal(top.body, 'Newer base images for the container image.\n\n- **Base images**: newer builds.');
});
