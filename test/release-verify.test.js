// Consumers verify a release with cosign and the release's own files (docs/install.html#verify). The release
// runs the same check (.github/scripts/verify-release.sh) before and after publishing, so the documented
// identity and the one the release checks cannot drift apart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dir, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const flag = (text, name) => text.match(new RegExp(`--${name} ("?)([^\\s")]+)\\1`))?.[2];

test('the documented identity flags are the ones the release verifies with', () => {
  const docs = read('docs/install.html'), script = read('.github/scripts/verify-release.sh');
  const ref = flag(docs, 'certificate-github-workflow-ref'), trigger = flag(docs, 'certificate-github-workflow-trigger');
  assert.equal(script.match(/ref=\$\{CERT_REF:-([^}]+)\}/)?.[1], ref);
  assert.equal(script.match(/trigger=\$\{CERT_TRIGGER:-([^}]+)\}/)?.[1], trigger);
  assert.equal(flag(docs, 'certificate-identity'), `https://github.com/PaloAltoNetworks/ai-user-portal/.github/workflows/release.yml@${ref}`);
  for (const name of ['type', 'certificate-oidc-issuer', 'certificate-github-workflow-repository']) {
    const want = flag(docs, name), got = flag(script, name);
    assert.ok(want && (got === want || script.includes(`--${name} "$repo"`) && want === 'PaloAltoNetworks/ai-user-portal'), `${name}: docs ${want}, script ${got}`);
  }
  assert.match(docs, /cosign verify-blob-attestation "\$\{ID\[@\]\}" \\\n\s+--bundle ai-user-portal-hosted\.yaml\.sigstore\.json ai-user-portal-hosted\.yaml/);
  assert.match(docs, /cosign verify-attestation "\$\{ID\[@\]\}" ghcr\.io\/paloaltonetworks\/ai-user-portal@sha256:/);
});

test('each release file gets its Sigstore bundle, and the release verifies before and after it publishes', () => {
  const wf = read('.github/workflows/release.yml');
  assert.match(wf, /cp "\$BUNDLE" "\$f\.sigstore\.json"/);
  assert.match(wf, /dist\/\*\.sigstore\.json/);
  const verify = wf.indexOf('.github/scripts/verify-release.sh dist'), publish = wf.indexOf('gh release create');
  assert.ok(verify > 0 && verify < publish, 'the release verifies its files before gh release create');
  assert.match(wf, /published:\n(.*\n)*?\s+needs: \[test, image, release\]/);
  assert.match(wf, /\.github\/scripts\/verify-release\.sh rel "\$IMAGE@\$DIGEST"/);
  // The published check downloads without a token: no GH_TOKEN in that job.
  const job = wf.slice(wf.indexOf('\n  published:'));
  assert.ok(!/GH_TOKEN|github\.token/.test(job), 'the published check uses no token');
  // cosign is pinned by SHA-256, like Trivy and gitleaks.
  assert.match(wf, /COSIGN_SHA256: [0-9a-f]{64}/);
});

test('the SBOMs name the app and the Bun runtime compiled into it; the image keeps Trivy\'s packages', async () => {
  const { binaries, image } = await import('../.github/scripts/sbom.mjs');
  const pkg = JSON.parse(read('package.json'));
  const opts = { version: 'v9.9.9', bun: '1.4.5', pkg, sha: 'abc' };
  const bin = binaries(opts);
  assert.equal(bin.bomFormat, 'CycloneDX');
  assert.equal(bin.metadata.component.purl, 'pkg:github/PaloAltoNetworks/ai-user-portal@v9.9.9');
  assert.ok(bin.components.some(c => c.purl === 'pkg:github/oven-sh/bun@bun-v1.4.5'));
  const trivy = { bomFormat: 'CycloneDX', components: [{ name: 'musl', version: '1.2.6-r3' }], dependencies: [], vulnerabilities: [{ id: 'CVE-1' }] };
  const img = image(trivy, opts);
  assert.deepEqual(img.components.map(c => c.name), ['musl', 'ai-user-portal', 'bun']);
  assert.equal(img.vulnerabilities, undefined, 'a scan result goes stale; the SBOM leaves it out');
  assert.throws(() => image({}, opts), /CycloneDX/);
  // The release's Bun is the one the SBOM names.
  assert.match(read('.github/workflows/release.yml'), /sbom\.mjs binaries "\$VERSION" "\$BUN_VERSION"/);
});

test('both SBOMs are attested, the image\'s pushed to the registry, and published with their bundles', () => {
  const wf = read('.github/workflows/release.yml');
  assert.match(wf, /uses: actions\/attest@[0-9a-f]{40} # v\d/);
  assert.match(wf, /sbom-path: sbom\/ai-user-portal-image\.cdx\.json\n\s+push-to-registry: true/);
  assert.match(wf, /sbom-path: dist\/ai-user-portal-binaries\.cdx\.json/);
  for (const f of ['ai-user-portal-binaries.cdx.json', 'ai-user-portal-image.cdx.json']) assert.ok(wf.includes(`dist/${f}`), f);
  const script = read('.github/scripts/verify-release.sh');
  assert.match(script, /--bundle ai-user-portal-binaries\.sbom\.sigstore\.json/);
  assert.match(script, /--bundle ai-user-portal-image\.sbom\.sigstore\.json --digest/);
  assert.match(read('docs/install.html'), /--bundle ai-user-portal-binaries\.sbom\.sigstore\.json ai-user-portal-linux-x64/);
});
