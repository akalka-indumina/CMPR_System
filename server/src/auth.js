// auth.js - server-side login, HttpOnly cookie sessions, password changes, persistent rate limiting,
// live officer session re-validation, and auth middleware.
import { createHash, randomBytes } from 'node:crypto';
import { Router } from 'express';
import { config } from './config.js';
import { getDb } from './db.js';
import { PORTAL_ROLES, PROFILE_COLLECTIONS } from './roles.js';
import { hashPassword, isStrongPassword, STRONG_PASSWORD_ERROR, verifyPassword } from './passwords.js';
import { checkOfficerStation, normalizeEmail, validateSessionOfficer } from './officerVerification.js';
import { actorFromAuth, logAudit, ROLE_LABEL, userRefFor } from './auditLog.js';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  createRateLimiter,
  generateLookupToken,
  hashLookupToken,
  parseCookies,
  SESSION_COOKIES,
  sessionCookieNameForPortal,
} from './security.js';

export { verifyPassword };

const col = name => getDb().collection(name);
const sha256 = value => createHash('sha256').update(value).digest('hex');

const rateLimiter = createRateLimiter({
  windowMs: config.rateLimitWindowMs,
  maxAttempts: config.rateLimitMaxFailures,
  getCollection: () => col('rateLimits'),
});

const isSecureRequest = req => Boolean(
  req.secure
  || req.headers['x-forwarded-proto'] === 'https'
  || config.nodeEnv === 'production',
);

// Extract session token from HttpOnly cookie (portal-aware) or Authorization: Bearer header.
function extractSessionToken(req) {
  const cookies = parseCookies(req.headers.cookie || '');
  const portalHeader = String(req.headers['x-cmpr-portal'] || '').toLowerCase();
  if (portalHeader === 'staff' && cookies[SESSION_COOKIES.staff]) {
    return cookies[SESSION_COOKIES.staff];
  }
  if (portalHeader === 'public' && cookies[SESSION_COOKIES.public]) {
    return cookies[SESSION_COOKIES.public];
  }
  if (cookies[SESSION_COOKIES.staff]) return cookies[SESSION_COOKIES.staff];
  if (cookies[SESSION_COOKIES.public]) return cookies[SESSION_COOKIES.public];

  const match = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
  return match ? match[1] : null;
}

// Revoke all active sessions for a given userId (used on admin password resets & deactivations).
export async function revokeUserSessions(userId) {
  if (!userId) return 0;
  const result = await col('sessions').deleteMany({ userId });
  return result.deletedCount || 0;
}

// Clear verified officer state from any station session currently using this officerId.
export async function clearVerifiedOfficerSessions(officerId) {
  if (!officerId) return 0;
  const result = await col('sessions').updateMany(
    { 'officer.id': officerId },
    { $unset: { officer: '' } },
  );
  return result.modifiedCount || 0;
}

// Reads session cookie (or Authorization: Bearer <token>) and returns { user, profile, role, sessionId, session } or null.
export async function authenticate(req) {
  const rawToken = extractSessionToken(req);
  if (!rawToken) return null;
  const session = await col('sessions').findOne({ _id: sha256(rawToken) });
  if (!session || session.expiresAt < new Date()) return null;
  const user = await col('users').findOne({ _id: session.userId });
  if (!user || !user.active || user.role !== session.role) return null;
  const profile = await col(PROFILE_COLLECTIONS[user.role]).findOne({ _id: user.profileId });
  if (!profile) return null;
  if (user.role === 'citizen' && profile.status !== 'Approved') return null;
  if ((user.role === 'station' || user.role === 'officer') && profile.active === false) return null;

  // Re-validate verified officer on station sessions against live DB state so deactivated
  // or transferred officers cannot continue using a previously verified station session.
  let activeSession = session;
  if (user.role === 'station' && session.officer?.id) {
    const [liveOfficerProfile, liveOfficerUser] = await Promise.all([
      col(PROFILE_COLLECTIONS.officer).findOne({ _id: session.officer.id }),
      col('users').findOne({ role: 'officer', profileId: session.officer.id }),
    ]);
    const check = validateSessionOfficer(session.officer, liveOfficerProfile, liveOfficerUser, profile);
    if (!check.valid) {
      await col('sessions').updateOne({ _id: session._id }, { $unset: { officer: '' } });
      activeSession = { ...session, officer: null };
    } else {
      activeSession = { ...session, officer: check.officer };
    }
  }

  return { user, profile, role: user.role, sessionId: session._id, session: activeSession };
}

// Express middleware: requireAuth() = any signed-in user, requireAuth(['admin']) = only admins.
export const requireAuth = roles => async (req, res, next) => {
  try {
    const auth = await authenticate(req);
    if (!auth) return res.status(401).json({ error: 'Please sign in again.' });
    if (roles && !roles.includes(auth.role)) {
      return res.status(403).json({ error: 'You do not have permission to do this.' });
    }
    req.auth = auth;
    next();
  } catch (error) {
    next(error);
  }
};

// A station account may only work once an active officer of THAT station is verified on the session.
export const requireVerifiedOfficer = (req, res, next) => {
  if (req.auth?.role === 'station' && !req.auth.session?.officer?.id) {
    return res.status(403).json({ error: 'Verify the officer using this station account first.', code: 'OFFICER_REQUIRED' });
  }
  next();
};

export const authRouter = Router();
const wrap = handler => (req, res, next) => handler(req, res, next).catch(next);

authRouter.post('/login', wrap(async (req, res) => {
  const { identifier, password, portal } = req.body || {};
  if (typeof identifier !== 'string' || typeof password !== 'string' || !PORTAL_ROLES[portal]) {
    return res.status(400).json({ error: 'Enter your sign-in name and password.' });
  }
  const name = identifier.trim().toLowerCase();
  const key = `login|${req.ip}|${name}`;
  if (await rateLimiter.isBlocked(key)) {
    return res.status(429).json({ error: 'Too many failed attempts. Try again in 15 minutes.' });
  }

  const users = await col('users').find({ role: { $in: PORTAL_ROLES[portal] }, active: true }).toArray();
  let matched = null;
  for (const user of users) {
    // Station accounts sign in with their Account ID; everyone else with email or ID.
    const names = (user.role === 'station' ? [user.profileId] : [user.email, user.id])
      .filter(Boolean).map(value => String(value).trim().toLowerCase());
    if (names.includes(name) && await verifyPassword(password, user)) { matched = user; break; }
  }
  const profile = matched && await col(PROFILE_COLLECTIONS[matched.role]).findOne({ _id: matched.profileId });
  const allowed = profile
    && !(matched.role === 'citizen' && profile.status !== 'Approved')
    && !((matched.role === 'station' || matched.role === 'officer') && profile.active === false);

  if (!allowed) {
    // For public portal sign-ins, check on the server whether a pending/rejected registration matches.
    if (portal === 'public') {
      const applications = await col('registrationApplications')
        .find({ status: { $ne: 'Approved' } })
        .sort({ submittedAt: -1 })
        .toArray();
      for (const item of applications) {
        if (normalizeEmail(item.email) === name && await verifyPassword(password, item)) {
          await rateLimiter.clear(key);
          // Issue a fresh lookup token since the applicant just proved their credentials.
          const lookupToken = generateLookupToken();
          await col('registrationApplications').updateOne(
            { _id: item._id },
            { $set: { lookupTokenHash: hashLookupToken(lookupToken) } },
          );
          const message = item.status === 'Rejected'
            ? `This application was rejected. Reference: ${item.referenceNumber}.`
            : `Application ${item.referenceNumber} is pending review. Dashboard access is not available yet.`;
          return res.status(403).json({
            error: message,
            code: item.status === 'Rejected' ? 'APPLICATION_REJECTED' : 'APPLICATION_PENDING',
            application: {
              referenceNumber: item.referenceNumber,
              status: item.status,
              lookupToken,
            },
          });
        }
      }
    }
    await rateLimiter.recordFailure(key);
    return res.status(401).json({ error: 'Incorrect credentials. Check your sign-in name and password.' });
  }

  await rateLimiter.clear(key);
  const token = randomBytes(32).toString('base64url');
  const maxAgeSeconds = config.sessionHours * 3600;
  await col('sessions').insertOne({ // only the HASH of the token is stored
    _id: sha256(token),
    userId: matched.id,
    role: matched.role,
    portal,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + maxAgeSeconds * 1000),
  });
  if (matched.role !== 'citizen') { // citizen sign-ins are NOT recorded; staff sign-ins are
    const who = matched.role === 'admin' ? 'Super Administrator' : matched.role === 'station' ? 'Station account' : `Officer ${profile.name}`;
    await logAudit({
      userId: matched.id, user: userRefFor(matched.role, matched, profile), userName: profile.name,
      role: ROLE_LABEL[matched.role], action: 'Login', desc: `${who} logged in`,
    });
  }
  const cookieName = sessionCookieNameForPortal(portal);
  res.setHeader('Set-Cookie', buildSessionCookie(cookieName, token, { maxAgeSeconds, secure: isSecureRequest(req) }));
  res.json({ user: { role: matched.role, id: matched.id } });
}));

authRouter.post('/logout', requireAuth(), wrap(async (req, res) => {
  await col('sessions').deleteOne({ _id: req.auth.sessionId });
  const portal = req.auth.role === 'citizen' ? 'public' : 'staff';
  const cookieName = sessionCookieNameForPortal(portal);
  res.setHeader('Set-Cookie', buildClearSessionCookie(cookieName, { secure: isSecureRequest(req) }));
  res.json({ ok: true });
}));

// ---------- Change own password (verified & hashed on the server) ----------
authRouter.post('/change-password', requireAuth(), wrap(async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string' || !currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Enter your current password and a new password.' });
  }
  const key = `pw|${req.ip}|${req.auth.user.id}`;
  if (await rateLimiter.isBlocked(key)) {
    return res.status(429).json({ error: 'Too many failed attempts. Try again in 15 minutes.' });
  }
  if (!(await verifyPassword(currentPassword, req.auth.user))) {
    await rateLimiter.recordFailure(key);
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }
  if (!isStrongPassword(newPassword)) {
    return res.status(400).json({ error: STRONG_PASSWORD_ERROR });
  }
  if (currentPassword === newPassword) {
    return res.status(400).json({ error: 'New password must be different from your current password.' });
  }

  await rateLimiter.clear(key);
  const { passwordSalt, passwordHash } = await hashPassword(newPassword);
  await col('users').updateOne(
    { _id: req.auth.user._id },
    { $set: { passwordSalt, passwordHash } },
  );
  // Revoke other active sessions for this user while keeping the current session alive.
  await col('sessions').deleteMany({ userId: req.auth.user.id, _id: { $ne: req.auth.sessionId } });
  await logAudit({
    ...actorFromAuth(req.auth),
    action: 'Password changed',
    desc: `${ROLE_LABEL[req.auth.role]} ${req.auth.profile?.name || req.auth.user.id}: password changed`,
  });
  res.json({ ok: true });
}));

// ---------- WHO is signed in right now? ----------
authRouter.get('/session', requireAuth(), wrap(async (req, res) => {
  res.json({ user: { role: req.auth.role, id: req.auth.user.id }, officer: req.auth.session.officer || null });
}));

// The officer types their own email + password. We check (1) credentials, then (2) station match.
authRouter.post('/verify-officer', requireAuth(['station']), wrap(async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
    return res.status(400).json({ error: 'Enter the officer email and password.' });
  }
  const key = `verify|${req.ip}|${req.auth.user.id}`;
  if (await rateLimiter.isBlocked(key)) {
    return res.status(429).json({ error: 'Too many failed attempts. Try again in 15 minutes.' });
  }

  const wanted = normalizeEmail(email);
  const candidates = await col('users').find({ role: 'officer', active: true }).toArray();
  let matched = null;
  for (const user of candidates) {
    if (normalizeEmail(user.email) === wanted && await verifyPassword(password, user)) { matched = user; break; }
  }
  const officerProfile = matched && await col(PROFILE_COLLECTIONS.officer).findOne({ _id: matched.profileId });
  const result = officerProfile
    ? checkOfficerStation(officerProfile, req.auth.profile)
    : { error: { status: 401, message: 'Email or password is incorrect.' } };

  if (result.error) {
    await rateLimiter.recordFailure(key);
    return res.status(result.error.status).json({ error: result.error.message });
  }
  await rateLimiter.clear(key);
  const officer = { ...result.officer, verifiedAt: new Date() };
  await col('sessions').updateOne({ _id: req.auth.sessionId }, { $set: { officer } });
  await logAudit({ ...actorFromAuth(req.auth), action: 'Station officer login', desc: `Officer ${officer.name} logged in` });
  res.json({ officer: result.officer });
}));

// "Switch officer": forget the verified officer so the next one has to verify.
authRouter.delete('/verify-officer', requireAuth(['station']), wrap(async (req, res) => {
  await col('sessions').updateOne({ _id: req.auth.sessionId }, { $unset: { officer: '' } });
  res.json({ ok: true });
}));
