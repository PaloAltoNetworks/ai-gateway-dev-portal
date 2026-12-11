// The hosted admin console's setup, kept in the Kubernetes Secret aiup-console-state instead of config.json on a
// disk the pod does not have. The setup holds the console's strongest credentials (the setup account, the key
// admin, the demo provider's admin), so it is sealed with AIUP_STATE_KEY, which only the console's environment
// holds: someone who can read the Secret alone gets nothing.
//
// The console keeps the setup in memory and calls save() as it always has. Each save is written in order, with the
// resourceVersion the console last read, and a request waits for its writes (flush) before it answers. If someone
// else wrote first (another console, or kubectl), the write fails with a conflict, the console goes back to what
// the Secret now holds, and the request says so. Nothing is silently overwritten, and nothing unsaved is shown as saved.
//
// seal.js does not fit here: it seals a key's value to the user portal's delivery key (X25519), bound to a person
// and a key. This is one symmetric key for one blob: HKDF-SHA256 from AIUP_STATE_KEY, then AES-256-GCM, with the
// Secret's namespace and name bound in, so the sealed setup does not open if copied into another Secret.
import crypto from 'node:crypto';
import { emptyConfig, normalizeConfig } from './config.js';
import { KubeError, b64, unb64 } from '../cluster/kube.js';

export const STATE_SECRET = 'aiup-console-state';
const DATA_KEY = 'state';
const PREFIX = 'aiups1.';
const MAX_BYTES = 700_000;   // a Secret holds at most 1 MiB, and base64 adds a third
const INFO = Buffer.from('ai-user-portal console state v1');

// AIUP_STATE_KEY: 32 bytes or more of randomness, in base64 or base64url (openssl rand -base64 32).
export function stateKey(raw) {
  const s = String(raw || '').trim();
  const bytes = /^[A-Za-z0-9+/_-]+={0,2}$/.test(s) ? Buffer.from(s, 'base64') : Buffer.alloc(0);
  if (bytes.length < 32) throw new KubeError('AIUP_STATE_KEY must be 32 bytes or more in base64. Make one with: openssl rand -base64 32');
  return Buffer.from(crypto.hkdfSync('sha256', bytes, Buffer.alloc(0), INFO, 32));
}

export function sealState(text, key, where) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(`${PREFIX}${where}`));
  return PREFIX + Buffer.concat([iv, c.update(text, 'utf8'), c.final(), c.getAuthTag()]).toString('base64url');
}

// The text, or throws when the sealed text was changed, sealed with another key, or sealed for another Secret.
export function openState(sealed, key, where) {
  if (typeof sealed !== 'string' || !sealed.startsWith(PREFIX)) throw new Error('not a sealed setup');
  const b = Buffer.from(sealed.slice(PREFIX.length), 'base64url');
  if (b.length < 12 + 16 + 1) throw new Error('too short');
  const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAAD(Buffer.from(`${PREFIX}${where}`));
  d.setAuthTag(b.subarray(-16));
  return Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString('utf8');
}

// kube: kube.js client. Reads the Secret, opens it, and checks with server-side dry runs that the console may also
// update and patch it, so a missing permission stops the console at startup instead of at the first save.
export async function openKubeState({ kube, name = STATE_SECRET, key, log = console.error }) {
  const k = stateKey(key);
  const where = `${kube.namespace}/${name}`;
  const label = `the Kubernetes Secret ${name} (namespace ${kube.namespace}), sealed`;
  const read = s => {
    const t = s.data?.[DATA_KEY];
    if (!t) return emptyConfig();
    let text;
    try { text = openState(unb64(t), k, where); } catch {
      throw new KubeError(`Secret ${name} holds a setup that does not open with this AIUP_STATE_KEY. It was sealed with another key, or for another Secret, or changed. Put back the key it was sealed with; or, to start setup again, empty the Secret's ${DATA_KEY} entry.`);
    }
    return normalizeConfig(JSON.parse(text));
  };
  let secret = await kube.get(name);
  let persisted = read(secret);
  await kube.update(secret, { dryRun: true });
  await kube.patch(name, secret.metadata.resourceVersion, {}, { dryRun: true });

  let current = persisted;
  let epoch = 0;              // moves on after a failed write, so saves made from the old state are dropped
  let chain = Promise.resolve();
  let failure = null;         // the first failed write since the last flush
  const store = {
    kind: 'kubernetes',
    label,
    onRevert: null,           // the console sets this: called with the setup the Secret holds after a failed write
    load: () => current,
    save(next) {
      current = next;
      const text = JSON.stringify(next), at = epoch;
      chain = chain.then(() => (at === epoch ? write(text) : null));
    },
    // Waits for every write so far. Rejects with the first that failed (a KubeError; status 409 for a conflict).
    async flush() {
      await chain;
      if (failure) { const f = failure; failure = null; throw f; }
    },
  };
  async function write(text) {
    try {
      if (text.length > MAX_BYTES) throw new KubeError('The setup is too large for one Kubernetes Secret.', 413);
      const sealed = b64(sealState(text, k, where));
      secret = await kube.update({ ...secret, data: { ...secret.data, [DATA_KEY]: sealed } });
      persisted = normalizeConfig(JSON.parse(text));
    } catch (err) {
      epoch++;
      if (err.status === 409) {
        try { secret = await kube.get(name); persisted = read(secret); } catch (again) { log(`Could not read Secret ${name} again after a conflict: ${again.message}`); }
        failure ||= new KubeError('Someone else changed the setup at the same time, so this change was not saved. The page now shows their change. Make yours again.', 409);
      } else failure ||= err;
      log(`The setup was not saved to Secret ${name}: ${err.message}`);
      current = persisted;
      store.onRevert?.(persisted);
    }
  }
  return store;
}
