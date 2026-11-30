// adminRoutes.js - per-record API endpoints for settings, station accounts, officers,
// stations, profiles, notifications, and citizen registrations.
// Keeps password hashing, Account ID generation, session revocation, and authorization strictly on the server.
import { randomUUID } from 'node:crypto';
import express, { Router } from 'express';
import { config } from './config.js';
import { getDb } from './db.js';
import { clearVerifiedOfficerSessions, requireAuth, revokeUserSessions } from './auth.js';
import { hashPassword, isStrongCitizenPassword, isStrongStaffPassword } from './passwords.js';
import { PROFILE_COLLECTIONS } from './roles.js';
import { actorFromAuth, logAudit } from './auditLog.js';
import { buildNextAccountId, sanitizeRegistrationApplication, sanitizeUser } from './dataGuard.js';
import { DISTRICTS, todayISO } from './complaintRules.js';
import {
  createRateLimiter,
  generateLookupToken,
  hashLookupToken,
  validateRegistrationDocuments,
  verifyRegistrationStatusAccess,
} from './security.js';
import { deleteDocuments, saveDocuments } from './store.js';

const col = name => getDb().collection(name);
const fail = (res, status, message) => res.status(status).json({ error: message });
const wrap = handler => (req, res, next) => handler(req, res, next).catch(next);
const clean = ({ _id, _order, ...record }) => record;
const text = (value, max = 250) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OFFICER_ID_PATTERN = /^SLP-\d{6}$/;
const PHONE_PATTERN = /^(?:\+94|0)\d{9}$/;
const NIC_PATTERN = /^(?:\d{9}[VX]|\d{12})$/;
const DRIVING_LICENCE_PATTERN = /^(?=.*\d)[A-Z0-9]{5,20}$/;
const GENDERS = new Set(['Male', 'Female']);
const normalizeIdentityNumber = value => String(value || '').trim().toUpperCase().replace(/[\s-]/g, '');

const registrationLimiter = createRateLimiter({
  windowMs: config.rateLimitWindowMs,
  maxAttempts: 20,
  getCollection: () => col('rateLimits'),
});

const registrationStatusLimiter = createRateLimiter({
  windowMs: config.rateLimitWindowMs,
  maxAttempts: config.rateLimitMaxFailures,
  getCollection: () => col('rateLimits'),
});

// Serializes station Account ID generation so two concurrent admins never get the same ID.
let accountIdLock = Promise.resolve();
const withAccountIdLock = task => {
  const run = accountIdLock.then(task);
  accountIdLock = run.catch(() => {});
  return run;
};

async function nextOrder(collectionName) {
  const [last] = await col(collectionName).find({}).sort({ _order: -1 }).limit(1).toArray();
  return typeof last?._order === 'number' ? last._order + 1 : 0;
}

export async function createNotification({ role, m, userId, complaintId, stationCode }) {
  const id = `NTF-${randomUUID()}`;
  const doc = {
    _id: id,
    id,
    role,
    m,
    ...(userId ? { userId } : {}),
    ...(stationCode ? { stationCode } : {}),
    ...(complaintId ? { complaintId } : {}),
    read: false,
    _order: -Date.now(),
  };
  await col('notifications').insertOne(doc);
  return clean(doc);
}

// Builds a strict MongoDB filter for notification updates matching dataGuard.canAccessNotification.
function notificationAccessFilter(auth) {
  if (auth.role === 'admin') return { role: 'admin' };
  if (auth.role === 'station') {
    return {
      role: 'station',
      stationCode: auth.profile?.stationCode || '__none__',
      $or: [{ userId: { $exists: false } }, { userId: '' }, { userId: auth.profile?.id }],
    };
  }
  return {
    role: auth.role,
    userId: auth.profile?.id || '__none__',
  };
}

const DEFAULT_SETTINGS = {
  systemName: 'Integrated Community Safety and Police Complaint Management System',
  organisation: 'Sri Lanka Police',
  timeZone: 'Asia/Colombo',
  notifications: {
    email: true,
    sms: false,
    digest: true,
  },
};

export const appRouter = Router();

// ==================== SYSTEM SETTINGS (admin) ====================
appRouter.get('/settings', requireAuth(['admin']), wrap(async (req, res) => {
  const saved = await col('settings').findOne({ _id: 'system' });
  const settings = {
    systemName: saved?.systemName || DEFAULT_SETTINGS.systemName,
    organisation: saved?.organisation || DEFAULT_SETTINGS.organisation,
    timeZone: saved?.timeZone || DEFAULT_SETTINGS.timeZone,
    notifications: {
      email: saved?.notifications?.email ?? DEFAULT_SETTINGS.notifications.email,
      sms: saved?.notifications?.sms ?? DEFAULT_SETTINGS.notifications.sms,
      digest: saved?.notifications?.digest ?? DEFAULT_SETTINGS.notifications.digest,
    },
    updatedAt: saved?.updatedAt || null,
  };
  res.json({
    settings,
    systemInfo: {
      version: config.appVersion,
      storage: 'MongoDB via Express API',
      serverDate: todayISO(),
      updatedAt: settings.updatedAt || todayISO(),
    },
  });
}));

appRouter.put('/settings', requireAuth(['admin']), wrap(async (req, res) => {
  const body = req.body || {};
  const existing = await col('settings').findOne({ _id: 'system' });
  const systemName = body.systemName !== undefined
    ? text(body.systemName, 160)
    : (existing?.systemName || DEFAULT_SETTINGS.systemName);
  const organisation = body.organisation !== undefined
    ? text(body.organisation, 120)
    : (existing?.organisation || DEFAULT_SETTINGS.organisation);
  const timeZone = body.timeZone !== undefined
    ? text(body.timeZone, 60)
    : (existing?.timeZone || DEFAULT_SETTINGS.timeZone);

  if (!systemName || !organisation) {
    return fail(res, 400, 'System name and organisation are required.');
  }
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date());
  } catch {
    return fail(res, 400, 'Select a valid time zone.');
  }

  const notifications = {
    email: typeof body.notifications?.email === 'boolean'
      ? body.notifications.email
      : (existing?.notifications?.email ?? DEFAULT_SETTINGS.notifications.email),
    sms: typeof body.notifications?.sms === 'boolean'
      ? body.notifications.sms
      : (existing?.notifications?.sms ?? DEFAULT_SETTINGS.notifications.sms),
    digest: typeof body.notifications?.digest === 'boolean'
      ? body.notifications.digest
      : (existing?.notifications?.digest ?? DEFAULT_SETTINGS.notifications.digest),
  };

  const updatedAt = new Date().toISOString();
  const doc = {
    _id: 'system',
    systemName,
    organisation,
    timeZone,
    notifications,
    updatedAt,
    updatedBy: req.auth.user.id,
  };
  await col('settings').replaceOne({ _id: 'system' }, doc, { upsert: true });
  await logAudit({
    ...actorFromAuth(req.auth),
    action: 'Settings updated',
    desc: `System settings updated (${organisation})`,
  });
  res.json({
    settings: { systemName, organisation, timeZone, notifications, updatedAt },
    systemInfo: {
      version: config.appVersion,
      storage: 'MongoDB via Express API',
      serverDate: todayISO(),
      updatedAt,
    },
  });
}));

// ==================== STATION ACCOUNTS (server-generated IDs + server-side hashing) ====================
appRouter.post('/station-accounts', requireAuth(['admin']), wrap(async (req, res) => {
  const { stationCode, password, active = true } = req.body || {};
  if (typeof stationCode !== 'string' || !stationCode.trim()) {
    return fail(res, 400, 'Select a police station.');
  }
  if (typeof password !== 'string' || !isStrongStaffPassword(password)) {
    return fail(res, 400, 'Password must be at least 8 characters with uppercase, lowercase, number, special character, and no spaces.');
  }
  const station = await col('stations').findOne({ _id: stationCode.trim() });
  if (!station || station.active === false) {
    return fail(res, 400, 'Select a valid, active police station.');
  }

  const credentials = await hashPassword(password);
  const created = await withAccountIdLock(async () => {
    const existingIds = (await col('accounts').find({}, { projection: { _id: 1, id: 1 } }).toArray())
      .map(item => item.id || item._id);
    const id = buildNextAccountId(existingIds, station.district, station.name);
    if (!id) throw new Error('Could not generate a station Account ID.');

    const profile = {
      _id: id,
      id,
      name: id,
      district: station.district,
      station: station.name,
      stationCode: station.code,
      tel: station.tel || '',
      active: Boolean(active),
      _order: -Date.now(),
    };
    const userId = `USR-${randomUUID()}`;
    const user = {
      _id: userId,
      id: userId,
      email: String(station.email || '').trim().toLowerCase(),
      ...credentials,
      role: 'station',
      profileId: id,
      active: profile.active,
      _order: await nextOrder('users'),
    };
    await col('accounts').insertOne(profile);
    try {
      await col('users').insertOne(user);
    } catch (error) {
      await col('accounts').deleteOne({ _id: id });
      throw error;
    }
    return { account: clean(profile), user: sanitizeUser(clean(user)) };
  });

  await logAudit({
    ...actorFromAuth(req.auth),
    action: 'Station account created',
    desc: `Account ${created.account.id} created for ${station.name}`,
  });
  res.status(201).json(created);
}));

appRouter.put('/station-accounts/:id', requireAuth(['admin']), wrap(async (req, res) => {
  const id = req.params.id;
  if (!SAFE_ID.test(id)) return fail(res, 400, 'Invalid account ID.');
  const existingProfile = await col('accounts').findOne({ _id: id });
  if (!existingProfile) return fail(res, 404, 'Station account not found.');
  const existingUser = await col('users').findOne({ role: 'station', profileId: id });

  const { password, active } = req.body || {};
  const nextActive = typeof active === 'boolean' ? active : Boolean(existingProfile.active);
  if (password) {
    if (typeof password !== 'string' || !isStrongStaffPassword(password)) {
      return fail(res, 400, 'Password must be at least 8 characters with uppercase, lowercase, number, special character, and no spaces.');
    }
  } else if (nextActive && !existingUser?.passwordHash) {
    return fail(res, 400, 'Set a password before activating this account.');
  }

  const credentials = password ? await hashPassword(password) : null;
  await col('accounts').updateOne({ _id: id }, { $set: { active: nextActive } });

  let updatedUser;
  if (existingUser) {
    const userUpdates = { active: nextActive, ...(credentials || {}) };
    await col('users').updateOne({ _id: existingUser._id }, { $set: userUpdates });
    updatedUser = { ...existingUser, ...userUpdates };
    // Revoke active sessions immediately when an admin resets the password or deactivates the account.
    if (credentials || !nextActive) {
      await revokeUserSessions(existingUser.id);
    }
  } else {
    const station = await col('stations').findOne({ _id: existingProfile.stationCode });
    const userId = `USR-${randomUUID()}`;
    updatedUser = {
      _id: userId,
      id: userId,
      email: String(station?.email || '').trim().toLowerCase(),
      ...(credentials || {}),
      role: 'station',
      profileId: id,
      active: nextActive,
      _order: await nextOrder('users'),
    };
    await col('users').insertOne(updatedUser);
  }

  if (existingProfile.active !== nextActive) {
    await logAudit({
      ...actorFromAuth(req.auth),
      action: nextActive ? 'Station account activated' : 'Station account deactivated',
      desc: `Account ${id}`,
    });
  }
  if (credentials) {
    await logAudit({
      ...actorFromAuth(req.auth),
      action: 'Password changed',
      desc: `Station account ${id}: password changed`,
    });
  }
  const updatedAccount = await col('accounts').findOne({ _id: id });
  res.json({ account: clean(updatedAccount), user: sanitizeUser(clean(updatedUser)) });
}));

// ==================== POLICE OFFICERS (server-side validation & hashing) ====================
appRouter.post('/officers', requireAuth(['admin']), wrap(async (req, res) => {
  const body = req.body || {};
  const id = text(body.id, 30);
  const name = text(body.name, 120);
  const email = text(body.email, 160).toLowerCase();
  const tel = String(body.tel || '').replace(/[\s-]/g, '');
  const rank = text(body.rank, 100);
  const stationCode = text(body.stationCode, 100);
  const password = body.password;
  const active = body.active !== undefined ? Boolean(body.active) : true;

  if (!OFFICER_ID_PATTERN.test(id)) return fail(res, 400, 'Use the format SLP-000000 (SLP, a hyphen, then 6 digits).');
  if (!name) return fail(res, 400, 'Full name is required.');
  if (!EMAIL_PATTERN.test(email)) return fail(res, 400, 'Enter a valid email address.');
  if (!PHONE_PATTERN.test(tel)) return fail(res, 400, 'Enter a valid contact number, e.g. 0771234567.');
  if (!rank) return fail(res, 400, 'Select a rank.');
  if (typeof password !== 'string' || !isStrongStaffPassword(password)) {
    return fail(res, 400, 'Password must be at least 8 characters with uppercase, lowercase, number, special character, and no spaces.');
  }

  const station = await col('stations').findOne({ _id: stationCode });
  if (!station || station.active === false) return fail(res, 400, 'Select a valid, active police station.');

  const existingOfficer = await col('officers').findOne({ _id: { $regex: `^${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } });
  if (existingOfficer) return fail(res, 409, 'This Officer ID is already in use.');

  const existingEmail = await col('users').findOne({ role: { $ne: 'station' }, email });
  if (existingEmail) return fail(res, 409, 'Email is already in use.');

  const credentials = await hashPassword(password);
  const profile = {
    _id: id,
    id,
    name,
    rank,
    tel,
    district: station.district,
    station: station.name,
    stationCode: station.code,
    active,
    _order: -Date.now(),
  };
  const userId = `USR-${randomUUID()}`;
  const user = {
    _id: userId,
    id: userId,
    email,
    ...credentials,
    role: 'officer',
    profileId: id,
    active,
    _order: await nextOrder('users'),
  };

  await col('officers').insertOne(profile);
  try {
    await col('users').insertOne(user);
  } catch (error) {
    await col('officers').deleteOne({ _id: id });
    throw error;
  }

  await logAudit({
    ...actorFromAuth(req.auth),
    action: 'Police officer created',
    desc: `Officer ${name} (${id}) added to ${station.name}`,
  });
  res.status(201).json({ officer: clean(profile), user: sanitizeUser(clean(user)) });
}));

appRouter.put('/officers/:id', requireAuth(['admin']), wrap(async (req, res) => {
  const id = req.params.id;
  if (!SAFE_ID.test(id)) return fail(res, 400, 'Invalid officer ID.');
  const existingProfile = await col('officers').findOne({ _id: id });
  if (!existingProfile) return fail(res, 404, 'Police officer not found.');
  const existingUser = await col('users').findOne({ role: 'officer', profileId: id });

  const body = req.body || {};
  const name = body.name !== undefined ? text(body.name, 120) : existingProfile.name;
  const email = body.email !== undefined ? text(body.email, 160).toLowerCase() : (existingUser?.email || '');
  const tel = body.tel !== undefined ? String(body.tel || '').replace(/[\s-]/g, '') : existingProfile.tel;
  const rank = body.rank !== undefined ? text(body.rank, 100) : existingProfile.rank;
  const stationCode = body.stationCode !== undefined ? text(body.stationCode, 100) : existingProfile.stationCode;
  const active = typeof body.active === 'boolean' ? body.active : Boolean(existingProfile.active);
  const password = body.password;

  if (!name) return fail(res, 400, 'Full name is required.');
  if (!EMAIL_PATTERN.test(email)) return fail(res, 400, 'Enter a valid email address.');
  if (!PHONE_PATTERN.test(tel)) return fail(res, 400, 'Enter a valid contact number, e.g. 0771234567.');
  if (!rank) return fail(res, 400, 'Select a rank.');

  const station = await col('stations').findOne({ _id: stationCode });
  if (!station) return fail(res, 400, 'Select a valid police station.');

  const emailTaken = await col('users').findOne({
    role: { $ne: 'station' },
    email,
    ...(existingUser ? { _id: { $ne: existingUser._id } } : {}),
  });
  if (emailTaken) return fail(res, 409, 'Email is already in use.');

  if (password) {
    if (typeof password !== 'string' || !isStrongStaffPassword(password)) {
      return fail(res, 400, 'Password must be at least 8 characters with uppercase, lowercase, number, special character, and no spaces.');
    }
  } else if (active && !existingUser?.passwordHash) {
    return fail(res, 400, 'Set a password before activating this officer.');
  }

  const credentials = password ? await hashPassword(password) : null;
  const stationChanged = existingProfile.stationCode !== station.code;
  const profileUpdates = {
    name,
    rank,
    tel,
    district: station.district,
    station: station.name,
    stationCode: station.code,
    active,
  };
  await col('officers').updateOne({ _id: id }, { $set: profileUpdates });

  let updatedUser;
  if (existingUser) {
    const userUpdates = { email, active, ...(credentials || {}) };
    await col('users').updateOne({ _id: existingUser._id }, { $set: userUpdates });
    updatedUser = { ...existingUser, ...userUpdates };
    // Revoke officer's own sessions on password reset or deactivation.
    if (credentials || !active) {
      await revokeUserSessions(existingUser.id);
    }
  } else {
    const userId = `USR-${randomUUID()}`;
    updatedUser = {
      _id: userId,
      id: userId,
      email,
      ...(credentials || {}),
      role: 'officer',
      profileId: id,
      active,
      _order: await nextOrder('users'),
    };
    await col('users').insertOne(updatedUser);
  }

  // Clear officer verification from any station sessions if deactivated, transferred, or password reset.
  if (!active || stationChanged || credentials) {
    await clearVerifiedOfficerSessions(id);
  }

  await logAudit({
    ...actorFromAuth(req.auth),
    action: existingProfile.active !== active
      ? (active ? 'Police officer activated' : 'Police officer deactivated')
      : 'Police officer updated',
    desc: `Officer ${name} (${id})`,
  });
  if (credentials) {
    await logAudit({
      ...actorFromAuth(req.auth),
      action: 'Password changed',
      desc: `Officer ${name}: password changed`,
    });
  }
  const updatedOfficer = await col('officers').findOne({ _id: id });
  res.json({ officer: clean(updatedOfficer), user: sanitizeUser(clean(updatedUser)) });
}));

// ==================== POLICE STATIONS TOGGLE (admin) ====================
appRouter.post('/stations/:code/toggle', requireAuth(['admin']), wrap(async (req, res) => {
  const code = req.params.code;
  if (!SAFE_ID.test(code)) return fail(res, 400, 'Invalid station code.');
  const station = await col('stations').findOne({ _id: code });
  if (!station) return fail(res, 404, 'Police station not found.');
  const active = station.active === false;
  await col('stations').updateOne({ _id: code }, { $set: { active } });
  await logAudit({
    ...actorFromAuth(req.auth),
    action: active ? 'Police station activated' : 'Police station deactivated',
    desc: station.name,
  });
  res.json({ station: clean({ ...station, active }) });
}));

// ==================== OWN PROFILE UPDATE (any signed-in non-station user) ====================
appRouter.put('/profile', requireAuth(), wrap(async (req, res) => {
  if (req.auth.role === 'station') {
    return fail(res, 403, 'Station account profiles are managed by a Super Administrator.');
  }
  const body = req.body || {};
  const name = text(body.name, 120);
  const email = text(body.email, 160).toLowerCase();
  const tel = text(body.tel, 30);
  const addr = text(body.addr, 300);
  const photo = typeof body.photo === 'string' ? body.photo : (req.auth.profile.photo || '');

  if (!name) return fail(res, 400, 'Full name is required.');
  if (!EMAIL_PATTERN.test(email)) return fail(res, 400, 'Enter a valid email address.');
  if (photo && !/^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(photo)) {
    return fail(res, 400, 'Profile photo must be a valid image.');
  }
  if (photo.length > 3 * 1024 * 1024) {
    return fail(res, 400, 'Profile photo must be smaller than 2 MB.');
  }

  const emailTaken = await col('users').findOne({
    role: { $ne: 'station' },
    email,
    _id: { $ne: req.auth.user._id },
  });
  if (emailTaken) return fail(res, 409, 'Another account already uses this email address.');

  const collectionName = PROFILE_COLLECTIONS[req.auth.role];
  const updates = { name, tel, addr, photo };
  await col(collectionName).updateOne({ _id: req.auth.profile._id }, { $set: updates });
  const emailChanged = email !== String(req.auth.user.email || '').trim().toLowerCase();
  if (emailChanged) {
    await col('users').updateOne({ _id: req.auth.user._id }, { $set: { email } });
  }

  await logAudit({
    ...actorFromAuth(req.auth),
    action: 'Profile updated',
    desc: `${name}: updated profile`,
  });
  if (emailChanged) {
    await logAudit({
      ...actorFromAuth(req.auth),
      action: 'Email changed',
      desc: `${name}: email changed`,
    });
  }
  const updatedProfile = await col(collectionName).findOne({ _id: req.auth.profile._id });
  res.json({ profile: clean(updatedProfile), email });
}));

// ==================== NOTIFICATIONS (strictly role-, station-, and user-scoped) ====================
appRouter.post('/notifications/:id/read', requireAuth(), wrap(async (req, res) => {
  const id = req.params.id;
  if (!SAFE_ID.test(id)) return fail(res, 400, 'Invalid notification ID.');
  const filter = { _id: id, ...notificationAccessFilter(req.auth) };
  await col('notifications').updateOne(filter, { $set: { read: true } });
  res.json({ ok: true });
}));

appRouter.post('/notifications/read-all', requireAuth(), wrap(async (req, res) => {
  const filter = { read: false, ...notificationAccessFilter(req.auth) };
  await col('notifications').updateMany(filter, { $set: { read: true } });
  res.json({ ok: true });
}));

// ==================== CITIZEN REGISTRATIONS (public submit + verified status, admin approve/reject) ====================
async function nextRegistrationReference() {
  const year = todayISO().slice(0, 4);
  const existing = await col('registrationApplications')
    .find({ referenceNumber: { $regex: `^REG-${year}-` } }, { projection: { referenceNumber: 1 } })
    .toArray();
  const prefix = `REG-${year}-`;
  const highest = existing.reduce((max, item) => {
    const num = Number(String(item.referenceNumber || '').slice(prefix.length));
    return Number.isSafeInteger(num) ? Math.max(max, num) : max;
  }, 0);
  const counter = await col('counters').findOneAndUpdate(
    { _id: `registration-${year}` },
    [{ $set: { seq: { $add: [{ $max: [{ $ifNull: ['$seq', 0] }, highest] }, 1] } } }],
    { upsert: true, returnDocument: 'after' },
  );
  return `${prefix}${String(counter.seq).padStart(5, '0')}`;
}

appRouter.post('/registrations', express.json({ limit: '20mb' }), wrap(async (req, res) => {
  const rateKey = `reg|${req.ip}`;
  if (await registrationLimiter.isBlocked(rateKey)) {
    return fail(res, 429, 'Too many registration requests. Please try again later.');
  }
  // Always count every attempt before DB lookups to prevent unthrottled account enumeration.
  await registrationLimiter.recordFailure(rateKey);

  const body = req.body || {};
  const fullName = text(body.fullName, 120);
  const documentType = body.documentType === 'Driving Licence' ? 'Driving Licence' : body.documentType === 'NIC' ? 'NIC' : '';
  const identityNumber = normalizeIdentityNumber(body.identityNumber);
  const dateOfBirth = text(body.dateOfBirth, 10);
  const gender = text(body.gender, 20);
  const email = text(body.email, 160).toLowerCase();
  const mobile = text(body.mobile, 25);
  const address = text(body.address, 300);
  const district = text(body.district, 40);
  const password = body.password;
  const previousReference = text(body.previousReferenceNumber, 40);

  if (!fullName || !documentType || !identityNumber || !dateOfBirth || !gender || !email || !mobile || !address || !district) {
    return fail(res, 400, 'Please fill in all required registration fields.');
  }
  if (!GENDERS.has(gender)) return fail(res, 400, 'Select Male or Female.');
  if (!DISTRICTS.includes(district)) return fail(res, 400, 'Select a valid district.');
  if (!EMAIL_PATTERN.test(email)) return fail(res, 400, 'Enter a valid email address.');
  if (documentType === 'NIC' && !NIC_PATTERN.test(identityNumber)) {
    return fail(res, 400, 'Use 9 digits + V/X or 12 digits for NIC.');
  }
  if (documentType === 'Driving Licence' && !DRIVING_LICENCE_PATTERN.test(identityNumber)) {
    return fail(res, 400, 'Enter a valid Driving Licence number.');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth) || dateOfBirth > todayISO()) {
    return fail(res, 400, 'Enter a valid date of birth that is not in the future.');
  }
  if (!/^\+?[\d\s()-]{7,20}$/.test(mobile)) return fail(res, 400, 'Enter a valid mobile number.');
  if (!isStrongCitizenPassword(password)) {
    return fail(res, 400, 'Password must be at least 8 characters with uppercase, lowercase, a number, a special character, and no spaces.');
  }

  const expectedSlots = documentType === 'NIC' ? ['front', 'back'] : ['licence'];
  if (!validateRegistrationDocuments(body.documents, expectedSlots)) {
    return fail(res, 400, 'Upload valid JPG or PNG identity document images (max 5 MB each).');
  }

  let previousApplication = null;
  if (previousReference) {
    previousApplication = await col('registrationApplications').findOne({
      referenceNumber: previousReference,
      status: 'Rejected',
    });
  }

  // Generic conflict message prevents distinguishing whether email vs. NIC/Driving Licence exists.
  const CONFLICT_MSG = 'Unable to submit registration with the provided details. If you already have an account or pending application, sign in or check your application status.';

  const existingUser = await col('users').findOne({ role: { $ne: 'station' }, email });
  if (existingUser) return fail(res, 409, CONFLICT_MSG);

  const activeApps = await col('registrationApplications').find({
    status: { $in: ['Pending Review', 'Resubmitted'] },
    ...(previousApplication ? { _id: { $ne: previousApplication._id } } : {}),
  }).toArray();
  if (activeApps.some(app => String(app.email || '').trim().toLowerCase() === email)) {
    return fail(res, 409, CONFLICT_MSG);
  }
  const existingCitizens = await col('citizens').find({}).toArray();
  if (existingCitizens.some(c => normalizeIdentityNumber(c.identityNumber || c.nic) === identityNumber)) {
    return fail(res, 409, CONFLICT_MSG);
  }
  if (activeApps.some(app => normalizeIdentityNumber(app.identityNumber || app.nic) === identityNumber)) {
    return fail(res, 409, CONFLICT_MSG);
  }

  const { passwordSalt, passwordHash } = await hashPassword(password);
  const lookupToken = generateLookupToken();
  const lookupTokenHash = hashLookupToken(lookupToken);
  const submittedAt = new Date().toISOString();
  const id = `APP-${randomUUID()}`;
  const applicantId = previousApplication?.applicantId || `APPL-${randomUUID()}`;
  const referenceNumber = await nextRegistrationReference();
  const status = previousApplication ? 'Resubmitted' : 'Pending Review';
  const reviewHistory = [
    ...(previousApplication?.reviewHistory || []),
    {
      status,
      at: submittedAt,
      actorId: applicantId,
      actorName: fullName,
      note: previousApplication ? 'Corrected application resubmitted.' : 'Application submitted for review.',
    },
  ];

  const application = {
    _id: id,
    id,
    referenceNumber,
    applicantId,
    fullName,
    nic: documentType === 'NIC' ? identityNumber : '',
    identityNumber,
    dateOfBirth,
    gender,
    email,
    mobile,
    address,
    district,
    documentType,
    documentSlots: expectedSlots,
    submittedAt,
    status,
    reviewHistory,
    previousApplicationId: previousApplication?.id || '',
    rejectionReason: '',
    reviewedById: '',
    reviewedByName: '',
    reviewedAt: '',
    passwordSalt,
    passwordHash,
    lookupTokenHash,
    _order: -Date.now(),
  };

  await saveDocuments(id, body.documents);
  try {
    await col('registrationApplications').insertOne(application);
  } catch (error) {
    await deleteDocuments(id).catch(() => {});
    throw error;
  }

  await createNotification({ role: 'admin', m: `New Citizen registration ${referenceNumber} awaits review.` });
  await createNotification({ role: 'citizen', userId: applicantId, m: `Registration application ${referenceNumber} submitted for review.` });
  await logAudit({
    userId: applicantId,
    user: identityNumber,
    userName: fullName,
    role: 'Citizen Applicant',
    action: previousApplication ? 'Registration resubmitted' : 'Registration submitted',
    desc: `Application ${referenceNumber}`,
  });

  res.status(201).json({
    application: {
      referenceNumber,
      status,
      submittedAt,
      lookupToken,
    },
  });
}));

function buildVerifiedStatusPayload(app) {
  const payload = {
    referenceNumber: app.referenceNumber,
    status: app.status,
    submittedAt: app.submittedAt,
    reviewedAt: app.reviewedAt || '',
    rejectionReason: app.status === 'Rejected' ? (app.rejectionReason || '') : '',
    documentType: app.documentType,
  };
  if (app.status === 'Rejected') {
    payload.prefill = {
      fullName: app.fullName,
      dateOfBirth: app.dateOfBirth,
      gender: app.gender,
      district: app.district,
      documentType: app.documentType,
    };
  }
  return payload;
}

// Verified, rate-limited registration status lookup.
// Requires either a valid high-entropy lookupToken OR matching email + identityNumber.
appRouter.post('/registrations/status', wrap(async (req, res) => {
  const rateKey = `reg-status|${req.ip}`;
  if (await registrationStatusLimiter.isBlocked(rateKey)) {
    return fail(res, 429, 'Too many status lookup attempts. Please try again later.');
  }

  const body = req.body || {};
  const referenceNumber = text(body.referenceNumber, 40);
  const lookupToken = typeof body.lookupToken === 'string' ? body.lookupToken.trim() : '';
  const email = text(body.email, 160).toLowerCase();
  const identityNumber = normalizeIdentityNumber(body.identityNumber);

  if (!SAFE_ID.test(referenceNumber)) {
    await registrationStatusLimiter.recordFailure(rateKey);
    return fail(res, 404, 'Registration application not found or verification failed.');
  }
  const app = await col('registrationApplications').findOne({ referenceNumber });
  if (!app || !verifyRegistrationStatusAccess(app, { lookupToken, email, identityNumber })) {
    await registrationStatusLimiter.recordFailure(rateKey);
    return fail(res, 404, 'Registration application not found or verification failed.');
  }

  res.json({ application: buildVerifiedStatusPayload(app) });
}));

// Legacy GET route: requires X-Registration-Token header + rate limiting (blocks unauthenticated PII enumeration).
appRouter.get('/registrations/status/:referenceNumber', wrap(async (req, res) => {
  const rateKey = `reg-status|${req.ip}`;
  if (await registrationStatusLimiter.isBlocked(rateKey)) {
    return fail(res, 429, 'Too many status lookup attempts. Please try again later.');
  }
  const referenceNumber = text(req.params.referenceNumber, 40);
  const lookupToken = typeof req.headers['x-registration-token'] === 'string'
    ? req.headers['x-registration-token'].trim()
    : '';
  if (!lookupToken) {
    await registrationStatusLimiter.recordFailure(rateKey);
    return fail(res, 401, 'Verification is required to view registration status.');
  }
  if (!SAFE_ID.test(referenceNumber)) {
    await registrationStatusLimiter.recordFailure(rateKey);
    return fail(res, 404, 'Registration application not found or verification failed.');
  }
  const app = await col('registrationApplications').findOne({ referenceNumber });
  if (!app || !verifyRegistrationStatusAccess(app, { lookupToken })) {
    await registrationStatusLimiter.recordFailure(rateKey);
    return fail(res, 404, 'Registration application not found or verification failed.');
  }
  res.json({ application: buildVerifiedStatusPayload(app) });
}));

// Admin approves a citizen registration (copies server-side password hash into users collection).
appRouter.post('/registrations/:id/approve', requireAuth(['admin']), wrap(async (req, res) => {
  const id = req.params.id;
  if (!SAFE_ID.test(id)) return fail(res, 400, 'Invalid application ID.');
  const app = await col('registrationApplications').findOne({ _id: id });
  if (!app) return fail(res, 404, 'Registration application not found.');
  if (!['Pending Review', 'Resubmitted'].includes(app.status)) {
    return fail(res, 409, 'This application has already been reviewed.');
  }

  const identityNumber = normalizeIdentityNumber(app.identityNumber || app.nic);
  const email = String(app.email || '').trim().toLowerCase();
  const [existingUser, existingCitizens] = await Promise.all([
    col('users').findOne({ role: { $ne: 'station' }, email }),
    col('citizens').find({}).toArray(),
  ]);
  if (existingUser || existingCitizens.some(c => normalizeIdentityNumber(c.identityNumber || c.nic) === identityNumber)) {
    return fail(res, 409, 'A matching Citizen account already exists. This application was not approved.');
  }

  const reviewedAt = new Date().toISOString();
  const citizen = {
    _id: app.applicantId,
    id: app.applicantId,
    status: 'Approved',
    name: app.fullName,
    nic: app.documentType === 'NIC' ? identityNumber : '',
    identityDocumentType: app.documentType,
    identityNumber,
    dateOfBirth: app.dateOfBirth,
    gender: app.gender,
    tel: app.mobile,
    addr: app.address,
    district: app.district,
    registrationApplicationId: app.id,
    _order: await nextOrder('citizens'),
  };
  const user = {
    _id: app.applicantId,
    id: app.applicantId,
    email,
    passwordSalt: app.passwordSalt,
    passwordHash: app.passwordHash,
    role: 'citizen',
    profileId: citizen.id,
    active: true,
    _order: await nextOrder('users'),
  };

  await col('citizens').insertOne(citizen);
  try {
    await col('users').insertOne(user);
  } catch (error) {
    await col('citizens').deleteOne({ _id: citizen._id });
    throw error;
  }

  const historyEntry = {
    status: 'Approved',
    at: reviewedAt,
    actorId: req.auth.user.id,
    actorName: req.auth.profile.name,
    note: 'Application approved by Super Administrator.',
  };
  const updatedApp = await col('registrationApplications').findOneAndUpdate(
    { _id: id },
    {
      $set: {
        status: 'Approved',
        reviewedById: req.auth.user.id,
        reviewedByName: req.auth.profile.name,
        reviewedAt,
        rejectionReason: '',
      },
      $push: { reviewHistory: historyEntry },
    },
    { returnDocument: 'after' },
  );

  await deleteDocuments(id).catch(() => {});
  await createNotification({
    role: 'citizen',
    userId: citizen.id,
    m: `Your registration application ${app.referenceNumber} was approved.`,
  });
  await logAudit({
    ...actorFromAuth(req.auth),
    action: 'Registration approved',
    desc: `Application ${app.referenceNumber} (${identityNumber})`,
  });

  res.json({
    application: sanitizeRegistrationApplication(clean(updatedApp)),
    citizen: clean(citizen),
    user: sanitizeUser(clean(user)),
  });
}));

// Admin rejects a citizen registration.
appRouter.post('/registrations/:id/reject', requireAuth(['admin']), wrap(async (req, res) => {
  const id = req.params.id;
  if (!SAFE_ID.test(id)) return fail(res, 400, 'Invalid application ID.');
  const reason = text(req.body?.reason, 1000);
  if (!reason) return fail(res, 400, 'A rejection reason is required.');

  const app = await col('registrationApplications').findOne({ _id: id });
  if (!app) return fail(res, 404, 'Registration application not found.');
  if (!['Pending Review', 'Resubmitted'].includes(app.status)) {
    return fail(res, 409, 'This application has already been reviewed.');
  }

  const reviewedAt = new Date().toISOString();
  const historyEntry = {
    status: 'Rejected',
    at: reviewedAt,
    actorId: req.auth.user.id,
    actorName: req.auth.profile.name,
    note: reason,
  };
  const updatedApp = await col('registrationApplications').findOneAndUpdate(
    { _id: id },
    {
      $set: {
        status: 'Rejected',
        reviewedById: req.auth.user.id,
        reviewedByName: req.auth.profile.name,
        reviewedAt,
        rejectionReason: reason,
      },
      $push: { reviewHistory: historyEntry },
    },
    { returnDocument: 'after' },
  );

  await deleteDocuments(id).catch(() => {});
  await createNotification({
    role: 'citizen',
    userId: app.applicantId,
    m: `Your registration application ${app.referenceNumber} was rejected. Check the application status for details.`,
  });
  await logAudit({
    ...actorFromAuth(req.auth),
    action: 'Registration rejected',
    desc: `Application ${app.referenceNumber} (${app.identityNumber || app.nic})`,
  });

  res.json({ application: sanitizeRegistrationApplication(clean(updatedApp)) });
}));
