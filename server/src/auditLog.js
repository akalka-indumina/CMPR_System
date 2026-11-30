// auditLog.js - the activity log. APPEND-ONLY: this file only ever INSERTS into `auditLogs`.
// There is no update or delete anywhere in the server, nothing in /api/data can touch it, and every
// entry carries a hash of the previous entry (a chain), so any later edit or deletion is detectable
// with GET /api/audit/verify.
import { createHash, randomUUID } from 'node:crypto';
import { getDb } from './db.js';

const col = () => getDb().collection('auditLogs');
const sha = value => createHash('sha256').update(value).digest('hex');

export const ROLE_LABEL = {
  admin: 'Super Administrator',
  station: 'Police Station Account',
  officer: 'Police Officer',
  citizen: 'Citizen',
};

const short = (value, max = 160) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

// What goes in the "User" column: Citizen -> NIC / ID number, Super Admin -> email,
// Station account -> Account ID, Officer -> Officer ID.
export function userRefFor(role, user, profile) {
  switch (role) {
    case 'citizen': return profile?.identityNumber || profile?.nic || profile?.id || user?.id || '';
    case 'admin': return user?.email || profile?.id || '';
    case 'station':
    case 'officer': return profile?.id || user?.profileId || user?.id || '';
    default: return user?.id || '';
  }
}

// auth = what authenticate() returns ({ role, user, profile, session })
export function actorFromAuth(auth) {
  if (!auth) return null;
  return {
    userId: auth.user.id,
    user: userRefFor(auth.role, auth.user, auth.profile),
    userName: auth.profile?.name || '',
    role: ROLE_LABEL[auth.role] || auth.role,
  };
}

// ---------- write (one at a time, so the chain stays in order) ----------
let queue = Promise.resolve();

async function write(entry) {
  const [last] = await col().find({}).sort({ seq: -1 }).limit(1).toArray();
  const seq = (last?.seq || 0) + 1;
  const record = {
    _id: entry.id || `ACT-${randomUUID()}`,
    seq,
    userId: String(entry.userId || ''),
    user: short(entry.user, 80),
    userName: short(entry.userName, 80),
    role: short(entry.role, 40),
    action: short(entry.action, 60),
    desc: short(entry.desc),
    dt: entry.dt || new Date().toISOString(),
    prevHash: last?.hash || '',
  };
  record.id = record._id;
  record.hash = sha(JSON.stringify([record.seq, record.id, record.userId, record.user, record.userName,
    record.role, record.action, record.desc, record.dt, record.prevHash]));
  await col().insertOne(record);
  return record;
}

// Never throws: a logging problem must not break the work the person is doing (it is printed on the server).
export function logAudit(entry) {
  const run = queue.then(() => write(entry));
  queue = run.catch(() => {});
  return run.catch(error => { console.error('Audit log could not be written:', error.message); return null; });
}

export async function logMany(entries) {
  for (const entry of entries) await logAudit(entry); // in order
}

// ---------- read / verify ----------
const present = ({ _id, seq, hash, prevHash, ...rest }) => rest; // eslint-disable-line no-unused-vars

export async function listAudit(limit = 2000) {
  const rows = await col().find({}).sort({ seq: -1 }).limit(limit).toArray();
  return rows.map(present);
}

export async function verifyChain() {
  const rows = await col().find({}).sort({ seq: 1 }).toArray();
  let previous = '';
  for (const r of rows) {
    const expected = sha(JSON.stringify([r.seq, r.id, r.userId, r.user, r.userName, r.role, r.action, r.desc, r.dt, r.prevHash]));
    if (r.prevHash !== previous || r.hash !== expected) return { ok: false, count: rows.length, brokenAt: r.id };
    previous = r.hash;
  }
  return { ok: true, count: rows.length };
}

// One time: copy entries of the old, editable `audit` list (written by the browser) into the protected log.
export async function importLegacyAudit() {
  const db = getDb();
  if (await col().findOne({})) return 0;
  const old = await db.collection('audit').find({}).toArray();
  if (!old.length) return 0;
  const citizens = new Map((await db.collection('citizens').find({}).toArray()).map(c => [c.id, c]));
  old.sort((a, b) => String(a.dt).localeCompare(String(b.dt)));
  for (const item of old) {
    const citizen = citizens.get(item.user) || citizens.get(item.applicantId);
    await logAudit({
      userId: item.user, user: citizen ? (citizen.identityNumber || citizen.nic) : item.user,
      userName: item.userName, role: item.role, action: item.action, desc: item.desc, dt: item.dt,
    });
  }
  return old.length;
}
