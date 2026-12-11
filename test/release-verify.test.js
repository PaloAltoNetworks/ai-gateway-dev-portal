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
