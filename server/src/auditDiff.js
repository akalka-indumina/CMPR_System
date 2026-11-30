// auditDiff.js - works out WHAT CHANGED when the browser saves the shared data (PUT /api/data)
// and turns it into short audit entries. Pure functions (no database), easy to test.
// The actor is the person making the request (known from the login token), never taken from the browser.
import { ROLE_LABEL, userRefFor } from './auditLog.js';
import { isDeepStrictEqual } from 'node:util';

const LABELS = {
  name: 'name', tel: 'phone', addr: 'address', photo: 'photo', email: 'email', rank: 'rank',
  station: 'station', stationCode: 'station', district: 'district', active: 'status', nic: 'NIC',
};
const SKIP = new Set(['_id', '_order', 'status']);

const byKey = (list, key) => new Map((list || []).map(item => [item[key], item]));
const changedFields = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])]
  .filter(k => !SKIP.has(k) && !isDeepStrictEqual(a[k], b[k]));
const labelList = fields => [...new Set(fields.map(f => LABELS[f] || f))].join(', ');
const roleKey = role => Object.keys(ROLE_LABEL).find(k => ROLE_LABEL[k] === role);

export function describeChanges(before, after, actor) {
  const out = [];
  const add = (action, desc, who = actor) => out.push({ ...who, action, desc });
  const isSelf = (collection, id) => Boolean(actor) && actor.profileCollection === collection && actor.profileId === id;

  // ----- who is this user record about? -----
  const profileOf = user => ({
    admin: byKey(after.administrators, 'id'), station: byKey(after.accounts, 'id'),
    officer: byKey(after.officers, 'id'), citizen: byKey(after.citizens, 'id'),
  }[user.role]?.get(user.profileId)
    || ({ admin: byKey(before.administrators, 'id'), station: byKey(before.accounts, 'id'),
      officer: byKey(before.officers, 'id'), citizen: byKey(before.citizens, 'id') }[user.role]?.get(user.profileId)));
  const subject = user => {
    const p = profileOf(user);
    switch (user.role) {
      case 'station': return `Station account ${user.profileId}`;
      case 'officer': return `Officer ${p?.name || user.profileId}`;
      case 'citizen': return `Citizen ${userRefFor('citizen', user, p)}`;
      default: return `Administrator ${p?.name || user.email}`;
    }
  };

  // ----- station accounts -----
  const accB = byKey(before.accounts, 'id');
  for (const acc of after.accounts || []) {
    const old = accB.get(acc.id);
    if (!old) { add('Station account created', `Account ${acc.id} created for ${acc.station || acc.stationCode}`); continue; }
    const fields = changedFields(old, acc);
    if (!fields.length) continue;
    if (fields.length === 1 && fields[0] === 'active') add(acc.active ? 'Station account activated' : 'Station account deactivated', `Account ${acc.id}`);
    else add(isSelf('accounts', acc.id) ? 'Profile updated' : 'Station account updated', `Account ${acc.id}: changed ${labelList(fields)}`);
  }
  for (const old of before.accounts || []) if (!byKey(after.accounts, 'id').has(old.id)) add('Station account deleted', `Account ${old.id} removed`);

  // ----- police officers -----
  const offB = byKey(before.officers, 'id');
  for (const o of after.officers || []) {
    const old = offB.get(o.id);
    if (!old) { add('Police officer created', `Officer ${o.name} (${o.id}) added to ${o.station || o.stationCode}`); continue; }
    const fields = changedFields(old, o);
    if (!fields.length) continue;
    if (fields.length === 1 && fields[0] === 'active') add(o.active ? 'Police officer activated' : 'Police officer deactivated', `Officer ${o.name} (${o.id})`);
    else add(isSelf('officers', o.id) ? 'Profile updated' : 'Police officer updated', `Officer ${o.name}: changed ${labelList(fields)}`);
  }
  for (const old of before.officers || []) if (!byKey(after.officers, 'id').has(old.id)) add('Police officer deleted', `Officer ${old.name} (${old.id}) removed`);

  // ----- administrators and citizens (profile edits) -----
  for (const [collection, label] of [['administrators', 'Administrator'], ['citizens', 'Citizen']]) {
    const oldBy = byKey(before[collection], 'id');
    for (const item of after[collection] || []) {
      const old = oldBy.get(item.id);
      if (!old) continue; // new citizen profiles come from an approved registration (logged below)
      const fields = changedFields(old, item);
      if (fields.length) {
        const who = collection === 'citizens' ? `Citizen ${item.identityNumber || item.nic || item.id}` : `${label} ${item.name}`;
        add(isSelf(collection, item.id) ? 'Profile updated' : `${label} updated`, `${who}: changed ${labelList(fields)}`);
      }
    }
  }

  // ----- sign-in details (email / password / on-off) -----
  const usersB = byKey(before.users, 'id');
  for (const user of after.users || []) {
    const old = usersB.get(user.id);
    if (!old) continue; // created together with the profile above
    if ((old.email || '') !== (user.email || '')) add('Email changed', `${subject(user)}: email changed`);
    if (old.passwordHash !== user.passwordHash) add('Password changed', `${subject(user)}: password changed`);
    if (old.active !== user.active) add(user.active ? 'Account activated' : 'Account deactivated', `${subject(user)}`);
  }

  // ----- police stations (master data) -----
  const stB = byKey(before.stations, 'code');
  for (const s of after.stations || []) {
    const old = stB.get(s.code);
    if (!old) { add('Police station added', `${s.name} (${s.district})`); continue; }
    const fields = changedFields(old, s);
    if (fields.length === 1 && fields[0] === 'active') add(s.active ? 'Police station activated' : 'Police station deactivated', s.name);
    else if (fields.length) add('Police station updated', `${s.name}: changed ${labelList(fields)}`);
  }
  for (const old of before.stations || []) if (!byKey(after.stations, 'code').has(old.code)) add('Police station deleted', old.name);

  // ----- citizen registrations -----
  const raB = byKey(before.registrationApplications, 'id');
  for (const app of after.registrationApplications || []) {
    const old = raB.get(app.id);
    const ref = app.referenceNumber;
    if (!old) {
      const resub = Boolean(app.previousApplicationId);
      out.push({
        userId: app.applicantId, user: app.identityNumber || app.nic || app.applicantId, userName: app.fullName,
        role: 'Citizen Applicant', action: resub ? 'Registration resubmitted' : 'Registration submitted', desc: `Application ${ref}`,
      });
    } else if (old.status !== app.status && (app.status === 'Approved' || app.status === 'Rejected')) {
      add(app.status === 'Approved' ? 'Registration approved' : 'Registration rejected',
        `Application ${ref} (${app.identityNumber || app.nic})`);
    }
  }
  return out;
}

export { roleKey };
