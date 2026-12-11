#!/usr/bin/env node
// CycloneDX SBOMs for a release. release.yml attests each one against what it describes, and publishes it.
//
//   node .github/scripts/sbom.mjs binaries VERSION BUN_VERSION > ai-user-portal-binaries.cdx.json
//   node .github/scripts/sbom.mjs image VERSION BUN_VERSION trivy.cdx.json > ai-user-portal-image.cdx.json
//
// A binary is `bun build --compile` of this repository: the app's own code, its npm dependencies (package.json
// has none today) and the Bun runtime. Scanners see none of that inside a compiled binary, so this file says so.
// The image SBOM is Trivy's (the Alpine packages) with the same components added for the binary in it.
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const REPO = 'PaloAltoNetworks/ai-user-portal';

export function appComponents({ version, bun, pkg, sha }) {
  const app = {
    type: 'application', 'bom-ref': 'ai-user-portal', name: 'ai-user-portal', version,
    purl: `pkg:github/${REPO}@${version}`, licenses: [{ license: { id: pkg.license } }],
    externalReferences: [{ type: 'vcs', url: `https://github.com/${REPO}${sha ? `/tree/${sha}` : ''}` }],
  };
  const runtime = {
    type: 'framework', 'bom-ref': 'bun', name: 'bun', version: bun,
    description: 'The Bun runtime, compiled into the binary by bun build --compile',
    purl: `pkg:github/oven-sh/bun@bun-v${bun}`, licenses: [{ license: { id: 'MIT' } }],
  };
  const deps = Object.entries(pkg.dependencies || {}).map(([name, range]) => ({
    type: 'library', 'bom-ref': `npm:${name}`, name, version: range, purl: `pkg:npm/${name.replace('@', '%40')}@${range}`,
  }));
  return { app, components: [runtime, ...deps] };
}

export function binaries({ version, bun, pkg, sha }) {
  const { app, components } = appComponents({ version, bun, pkg, sha });
  return {
    bomFormat: 'CycloneDX', specVersion: '1.6', serialNumber: `urn:uuid:${randomUUID()}`, version: 1,
    metadata: { timestamp: new Date().toISOString(), component: app },
    components,
    dependencies: [{ ref: app['bom-ref'], dependsOn: components.map(c => c['bom-ref']) }],
  };
}

export function image(trivy, { version, bun, pkg, sha }) {
  if (trivy?.bomFormat !== 'CycloneDX') throw new Error('not a CycloneDX SBOM');
  const { app, components } = appComponents({ version, bun, pkg, sha });
  const out = structuredClone(trivy);
  delete out.vulnerabilities; // a scan result, not a bill of materials; it goes stale
  out.components = [...(out.components || []), app, ...components];
  out.dependencies = [...(out.dependencies || []), { ref: app['bom-ref'], dependsOn: components.map(c => c['bom-ref']) }];
  return out;
}

function main() {
  const [kind, version, bun, trivyFile] = process.argv.slice(2);
  if (!/^v\d+\.\d+\.\d+$/.test(version || '') || !/^\d+\.\d+\.\d+$/.test(bun || '') || !['binaries', 'image'].includes(kind) || (kind === 'image' && !trivyFile)) {
    console.error('usage: sbom.mjs binaries VERSION BUN_VERSION | image VERSION BUN_VERSION TRIVY_CDX_JSON');
    process.exit(2);
  }
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const opts = { version, bun, pkg, sha: process.env.GITHUB_SHA };
  const bom = kind === 'binaries' ? binaries(opts) : image(JSON.parse(readFileSync(trivyFile, 'utf8')), opts);
  process.stdout.write(JSON.stringify(bom, null, 2) + '\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
