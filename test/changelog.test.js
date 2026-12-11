// The patch release dependencies.yml writes for a pull request that updates base images,
// and the machine-readable docs/changelog.json feed emitted from CHANGELOG.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { depsRelease, releases, day, feed, feedJson, notes } from '../.github/scripts/changelog.mjs';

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

test('feed emits the cross-project changelog schema with ISO dates, sections, and URLs', () => {
  const sample = [
    '# Changelog',
    '',
    '## 1.2.0 · 5 January 2026',
    '',
    'Summary line.',
    '',
    '### Added',
    '- **Feature A.** Added it.',
    '### Fixed',
    '- **Bug B.** Fixed it.',
    '',
    '## 1.1.0 · 9 December 2025',
    '',
    '- **Only bullet.** No summary line.',
    '',
  ].join('\n');
  const out = feed(releases(sample), '1.2.0');
  assert.equal(out.project, 'gatewa');
  assert.equal(out.name, 'Prisma AIRS AI User Portal');
  assert.equal(out.repo, 'PaloAltoNetworks/ai-user-portal');
  assert.equal(out.current_version, '1.2.0');
  assert.equal(out.entries.length, 2);

  assert.deepEqual(out.entries[0], {
    version: '1.2.0',
    date: '2026-01-05',
    summary: 'Summary line.',
    sections: {
      Added: ['**Feature A.** Added it.'],
      Fixed: ['**Bug B.** Fixed it.'],
    },
    markdown: 'Summary line.\n\n### Added\n- **Feature A.** Added it.\n### Fixed\n- **Bug B.** Fixed it.',
    url: 'https://paloaltonetworks.github.io/ai-user-portal/changelog.html#v1-2-0',
    release_url: 'https://github.com/PaloAltoNetworks/ai-user-portal/releases/tag/v1.2.0',
  });
  assert.equal(out.entries[1].date, '2025-12-09');
  assert.equal(out.entries[1].summary, '');
  assert.deepEqual(out.entries[1].sections, { Changes: ['**Only bullet.** No summary line.'] });
  assert.equal(out.entries[1].url, 'https://paloaltonetworks.github.io/ai-user-portal/changelog.html#v1-1-0');
});

test('docs/changelog.json matches CHANGELOG.md and package.json', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const raw = fs.readFileSync(new URL('../docs/changelog.json', import.meta.url), 'utf8');
  const rs = releases();
  assert.equal(raw, feedJson(rs, pkg.version));
  const parsed = JSON.parse(raw);
  assert.equal(parsed.current_version, pkg.version);
  assert.equal(parsed.entries.length, rs.length);
  for (const [i, r] of rs.entries()) {
    assert.equal(parsed.entries[i].version, r.version);
    assert.match(parsed.entries[i].date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(parsed.entries[i].markdown, r.body);
    assert.ok(Object.keys(parsed.entries[i].sections).length > 0, `${r.version} has no parsed sections`);
  }
});

test('release notes carry every version since the last published release, so a failed release loses nothing', () => {
  const rs = releases(`# Changelog\n\n## 1.3.0 · 3 May 2026\n\nThree.\n\n## 1.2.0 · 2 May 2026\n\nTwo.\n\n## 1.1.0 · 1 May 2026\n\nOne.\n`);
  assert.equal(notes(rs, 'v1.3.0'), 'Three.\n');
  assert.equal(notes(rs, 'v1.3.0', 'v1.2.0'), 'Three.\n', 'the previous version was published: just this one');
  assert.equal(notes(rs, 'v1.3.0', ''), 'Three.\n');
  const caught = notes(rs, 'v1.3.0', 'v1.1.0');
  assert.match(caught, /^Also in this release: 1\.2\.0, whose own releases were not published\.\n\n## 1\.3\.0 · 3 May 2026\n\nThree\.\n\n## 1\.2\.0 · 2 May 2026\n\nTwo\.\n$/);
  assert.equal(notes(rs, 'v1.3.0', 'v9.9.9'), 'Three.\n', 'an unknown last release: just this one');
  assert.throws(() => notes(rs, 'v2.0.0'), /no section for v2\.0\.0/);
  const wf = fs.readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.ok(wf.includes('node .github/scripts/changelog.mjs notes "$VERSION" "$last" > notes.md'));
});
