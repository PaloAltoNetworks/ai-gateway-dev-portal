// Builds the hosted install's kustomize base from the rendered install file (release.yml):
//   node .github/scripts/kustomize-base.mjs <ai-user-portal-hosted.yaml> <out dir>
// writes <out dir>/ai-user-portal-hosted.yaml, the same file without the ConfigMap aiup-install, and
// <out dir>/kustomization.yaml (deploy/kustomize), which generates that ConfigMap so an overlay can merge its values.
// kustomize merges a generator only into a generated ConfigMap, not into one from a resource file.
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const [src, out] = process.argv.slice(2);
if (!src || !out) { console.error('usage: kustomize-base.mjs <ai-user-portal-hosted.yaml> <out dir>'); process.exit(2); }
const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const parts = readFileSync(src, 'utf8').split(/\n---\n/);
const isInstall = p => /^kind: ConfigMap$/m.test(p) && /^ {2}name: aiup-install$/m.test(p);
const kept = parts.filter(p => !isInstall(p));
if (parts.length - kept.length !== 1) { console.error(`expected one ConfigMap aiup-install in ${src}, found ${parts.length - kept.length}`); process.exit(1); }
kept[0] = kept[0].replace(/^/, '# In this kustomize base, the ConfigMap aiup-install comes from kustomization.yaml.\n#\n');
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'ai-user-portal-hosted.yaml'), kept.join('\n---\n'));
copyFileSync(join(root, 'deploy/kustomize/kustomization.yaml'), join(out, 'kustomization.yaml'));
console.log(`Wrote ${out}/ai-user-portal-hosted.yaml and ${out}/kustomization.yaml`);
