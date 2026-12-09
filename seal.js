// Sealed key delivery. A new API key's full value exists only in the answer to create or rotate. When the
// admin console makes or rotates a key for someone, it seals that value to the user portal's delivery key
// and writes it into the key's description. Only the user portal holds the private half (KEY_DELIVERY_KEY),
// and it opens a sealed value only for the person the key belongs to. The console never shows the value,
// and anyone who can read keys in Strata Cloud Manager sees only the sealed text.
//
// X25519 with a fresh key per seal, HKDF-SHA256 and AES-256-GCM. The workspace and the person's user ID are
// bound in, so a sealed value copied onto someone else's key does not open.
import crypto from 'node:crypto';

export const SEAL_PREFIX = 'aiup1.';
export const DESCRIPTION_MAX = 200;   // the gateway refuses a longer key description (verified live)
const SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const INFO = Buffer.from('ai-user-portal key delivery v1');

const privateKeyOf = raw => {
  const b = typeof raw === 'string' ? Buffer.from(raw, 'base64url') : null;
  if (!b || b.length !== 32 || b.toString('base64url') !== raw) throw new Error('KEY_DELIVERY_KEY must be 32 bytes in base64url');
  return crypto.createPrivateKey({ key: Buffer.concat([PKCS8, b]), format: 'der', type: 'pkcs8' });
};
const rawPublic = key => crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32);
const aad = ({ workspaceId, userId }) => Buffer.from(`aiup1|${workspaceId}|${userId}`);
const keyFor = (shared, ephRaw) => Buffer.from(crypto.hkdfSync('sha256', shared, ephRaw, INFO, 32));

export const newDeliveryKey = () => crypto.generateKeyPairSync('x25519').privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('base64url');
// Throws on a malformed key, so the portal refuses to start rather than fail at the first reveal.
export const checkDeliveryKey = raw => { privateKeyOf(raw); return raw; };
// A short name for the public half: /healthz shows it, so the console can tell the deployed portal has the key.
export const deliveryFingerprint = raw => crypto.createHash('sha256').update(rawPublic(privateKeyOf(raw))).digest('hex').slice(0, 16);

// A service key belongs to no one person: its value is bound to the key itself, so a sealed value copied
// onto another key does not open, and the portal decides who may see it from the key's owner label.
export const serviceSeal = (workspaceId, keyId) => ({ workspaceId, userId: `service:${keyId}` });

// who = { workspaceId, userId }. Returns the text for the key's description.
export function sealForDescription(secret, deliveryKey, who) {
  const eph = crypto.generateKeyPairSync('x25519');
  const ephRaw = rawPublic(eph.privateKey);
  const k = keyFor(crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: crypto.createPublicKey(privateKeyOf(deliveryKey)) }), ephRaw);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', k, iv);
  c.setAAD(aad(who));
  const ct = Buffer.concat([c.update(String(secret), 'utf8'), c.final(), c.getAuthTag()]);
  const text = `AI User Portal sealed key ${SEAL_PREFIX}${Buffer.concat([ephRaw, iv, ct]).toString('base64url')}`;
  if (text.length > DESCRIPTION_MAX) throw new Error('The key is too long to seal into its description');
  return text;
}

export const isSealed = description => typeof description === 'string' && description.includes(SEAL_PREFIX);
// A short name for the sealed value in a description, or null: the user portal remembers which ones it has
// shown (reveals.js), and a rotated key's new sealed value has a new name.
export const sealId = description => {
  const m = typeof description === 'string' && description.match(/aiup1\.[A-Za-z0-9_-]+/);
  return m ? crypto.createHash('sha256').update(m[0]).digest('base64url').slice(0, 16) : null;
};

// The key's value, or null when the text holds no sealed value, or it was sealed for another key, person
// or portal, or it was changed.
export function openSealed(description, deliveryKey, who) {
  const m = typeof description === 'string' && description.match(/aiup1\.([A-Za-z0-9_-]{80,300})/);
  if (!m) return null;
  const b = Buffer.from(m[1], 'base64url');
  if (b.length < 32 + 12 + 16 + 1) return null;
  try {
    const ephRaw = b.subarray(0, 32);
    const eph = crypto.createPublicKey({ key: Buffer.concat([SPKI, ephRaw]), format: 'der', type: 'spki' });
    const k = keyFor(crypto.diffieHellman({ privateKey: privateKeyOf(deliveryKey), publicKey: eph }), ephRaw);
    const d = crypto.createDecipheriv('aes-256-gcm', k, b.subarray(32, 44));
    d.setAAD(aad(who));
    d.setAuthTag(b.subarray(-16));
    return Buffer.concat([d.update(b.subarray(44, -16)), d.final()]).toString('utf8');
  } catch { return null; }
}
