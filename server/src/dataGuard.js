// dataGuard.js - enforces role-based access control on "/api/data" reads and writes,
// strips password hashes & lookup secrets before sending data to browsers,
// enforces strict station/user notification isolation, and generates station Account IDs.
import { isDeepStrictEqual } from 'node:util';
import { PROFILE_COLLECTIONS } from './roles.js';

// Only a Super Administrator may change these lists freely.
const PROTECTED = {
  users: 'id',
  administrators: 'id',
  citizens: 'id',
  accounts: 'id',
  officers: 'id',
  stations: 'code',
  registrationApplications: 'id',
};

// A signed-in user may edit just these fields of their OWN records (Profile page).
const OWN_PROFILE_FIELDS = new Set(['name', 'tel', 'addr', 'photo']);
const OWN_USER_FIELDS = new Set(['email']);

const changedKeys = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])]
  .filter(key => !isDeepStrictEqual(a[key], b[key]));

// Remove password credentials before sending user records to ANY browser (including admin).
export function sanitizeUser(user) {
  if (!user || typeof user !== 'object') return user;
  const { passwordHash, passwordSalt, password, ...rest } = user;
  return {
    ...rest,
    hasPassword: Boolean(passwordHash && passwordSalt),
  };
}

// Remove password credentials & lookup token hashes from citizen registration applications before sending to admins.
export function sanitizeRegistrationApplication(application) {
  if (!application || typeof application !== 'object') return application;
  const { passwordHash, passwordSalt, password, lookupTokenHash, ...rest } = application;
  return rest;
}

// Strict per-role, per-station, and per-user notification visibility rule.
// Fails closed: station accounts MUST match stationCode; citizens & officers MUST match userId.
export function canAccessNotification(auth, notification) {
  if (!auth || !notification || notification.role !== auth.role) return false;
  if (auth.role === 'admin') return true;
  if (auth.role === 'station') {
    const stationCode = auth.profile?.stationCode;
    if (!stationCode) return false;
    if (notification.userId && notification.userId !== auth.profile?.id) return false;
    return Boolean(notification.stationCode) && notification.stationCode === stationCode;
  }
  if (auth.role === 'officer' || auth.role === 'citizen') {
    return Boolean(notification.userId) && notification.userId === auth.profile?.id;
  }
  return false;
}

// Filter app data so every role only receives the collections and records it actually needs.
// Returns null if unauthenticated.
export function scopeDataForRole(auth, data) {
  if (!auth || !data) return null;

  const users = (data.users || []).map(sanitizeUser);
  const stations = data.stations || [];
  const notifications = (data.notifications || []).filter(n => canAccessNotification(auth, n));

  if (auth.role === 'admin') {
    return {
      users,
      administrators: data.administrators || [],
      citizens: data.citizens || [],
      accounts: data.accounts || [],
      stations,
      officers: data.officers || [],
      notifications,
      registrationApplications: (data.registrationApplications || []).map(sanitizeRegistrationApplication),
    };
  }

  if (auth.role === 'station') {
    const stationCode = auth.profile?.stationCode;
    const stationOfficers = (data.officers || []).filter(o => o.stationCode === stationCode);
    const officerIds = new Set(stationOfficers.map(o => o.id));
    return {
      users: users.filter(u => u.id === auth.user.id || (u.role === 'officer' && officerIds.has(u.profileId))),
      administrators: [],
      citizens: [],
      accounts: (data.accounts || []).filter(a => a.id === auth.profile.id),
      stations,
      officers: stationOfficers,
      notifications,
      registrationApplications: [],
    };
  }

  if (auth.role === 'officer') {
    const stationCode = auth.profile?.stationCode;
    const stationOfficers = (data.officers || [])
      .filter(o => o.stationCode === stationCode)
      .map(o => (o.id === auth.profile.id ? o : { id: o.id, name: o.name, rank: o.rank, station: o.station, stationCode: o.stationCode, active: o.active }));
    return {
      users: users.filter(u => u.id === auth.user.id),
      administrators: [],
      citizens: [],
      accounts: [],
      stations,
      officers: stationOfficers,
      notifications,
      registrationApplications: [],
    };
  }

  if (auth.role === 'citizen') {
    return {
      users: users.filter(u => u.id === auth.user.id),
      administrators: [],
      citizens: (data.citizens || []).filter(c => c.id === auth.profile.id),
      accounts: [],
      stations: stations.filter(s => s.active !== false),
      // Minimal officer reference (id + name + rank only) so assigned officer name renders on complaints.
      officers: (data.officers || []).map(o => ({ id: o.id, name: o.name, rank: o.rank || '' })),
      notifications,
      registrationApplications: [],
    };
  }

  return null;
}

// Re-attach existing passwordSalt/passwordHash/lookupTokenHash from the database when an admin saves sanitized records.
export function mergePreservedCredentials(current, incoming) {
  if (!current || !incoming) return incoming;
  const usersById = new Map((current.users || []).map(u => [u.id, u]));
  const appsById = new Map((current.registrationApplications || []).map(a => [a.id, a]));

  const mergedUsers = (incoming.users || []).map(user => {
    const { hasPassword, ...cleanUser } = user;
    if (cleanUser.passwordSalt && cleanUser.passwordHash) return cleanUser;
    const existing = usersById.get(cleanUser.id);
    if (existing?.passwordSalt && existing?.passwordHash) {
      return { ...cleanUser, passwordSalt: existing.passwordSalt, passwordHash: existing.passwordHash };
    }
    return cleanUser;
  });

  const mergedApps = (incoming.registrationApplications || []).map(app => {
    const existing = appsById.get(app.id);
    const next = { ...app };
    if ((!next.passwordSalt || !next.passwordHash) && existing?.passwordSalt && existing?.passwordHash) {
      next.passwordSalt = existing.passwordSalt;
      next.passwordHash = existing.passwordHash;
    }
    if (!next.lookupTokenHash && existing?.lookupTokenHash) {
      next.lookupTokenHash = existing.lookupTokenHash;
    }
    return next;
  });

  return {
    ...incoming,
    users: mergedUsers,
    registrationApplications: mergedApps,
  };
}

// Protect PUT /api/data against unauthorized edits to ANY collection (including notifications & registrations).
export function checkDataWrite(auth, current, incoming) {
  if (!auth) return 'Please sign in to modify application data.';
  if (auth.role === 'admin') return null;

  for (const [name, keyField] of Object.entries(PROTECTED)) {
    const before = current[name] || [];
    const after = incoming[name] || [];
    if (isDeepStrictEqual(before, after)) continue;
    if (name === 'registrationApplications') {
      return 'Only a Super Administrator may modify registration applications.';
    }
    if (before.length !== after.length) return `You are not allowed to add or remove "${name}".`;

    const beforeById = new Map(before.map(item => [item[keyField], item]));
    for (const item of after) {
      const old = beforeById.get(item[keyField]);
      if (!old) return `You are not allowed to add or remove "${name}".`;
      const keys = changedKeys(old, item);
      if (!keys.length) continue;
      const ownUser = name === 'users' && item.id === auth.user.id;
      const ownProfile = name === PROFILE_COLLECTIONS[auth.role] && item.id === auth.profile.id;
      const allowed = ownUser ? OWN_USER_FIELDS : ownProfile ? OWN_PROFILE_FIELDS : null;
      if (!allowed || keys.some(key => !allowed.has(key))) {
        return `You are not allowed to change this record in "${name}".`;
      }
    }
  }

  // Notifications: non-admins cannot delete or alter other roles'/stations'/users' notifications;
  // they may only mark notifications they are authorized to access as read.
  const beforeNotifs = current.notifications || [];
  const afterNotifs = incoming.notifications || [];
  if (!isDeepStrictEqual(beforeNotifs, afterNotifs)) {
    if (beforeNotifs.length !== afterNotifs.length) {
      return 'You are not allowed to add or remove notifications directly.';
    }
    const beforeById = new Map(beforeNotifs.map(n => [n.id, n]));
    for (const item of afterNotifs) {
      const old = beforeById.get(item.id);
      if (!old) return 'You are not allowed to add or remove notifications directly.';
      const keys = changedKeys(old, item);
      if (!keys.length) continue;
      const canMarkRead = canAccessNotification(auth, old)
        && keys.length === 1 && keys[0] === 'read' && item.read === true;
      if (!canMarkRead) {
        return 'You are not allowed to modify this notification.';
      }
    }
  }

  return null;
}

// Server-side Station Account ID generator (e.g. ColomboHomagama001, ColomboHomagama002).
const compact = text => String(text || '')
  .split(/[^A-Za-z0-9]+/)
  .filter(Boolean)
  .map(word => word.charAt(0).toUpperCase() + word.slice(1))
  .join('');

export const accountIdPrefix = (district, stationName) => compact(district) + compact(stationName);

export function buildNextAccountId(existingIds, district, stationName) {
  const prefix = accountIdPrefix(district, stationName);
  if (!prefix) return '';
  const pattern = new RegExp(`^${prefix}(\\d+)$`, 'i');
  const highest = (existingIds || []).reduce((max, id) => {
    const match = pattern.exec(String(id || ''));
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);
  return `${prefix}${String(highest + 1).padStart(3, '0')}`;
}
