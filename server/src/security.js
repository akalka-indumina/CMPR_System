// security.js - security headers, CORS allowlist, cookie/CSRF helpers, persistent rate limiting,
// registration lookup verification, and document validation.
// Zero external dependencies so it works out of the box alongside Express + MongoDB.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const ALLOWED_DOCUMENT_SLOTS = new Set(['front', 'back', 'licence']);
const IMAGE_DATA_URL_PATTERN = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]+=*)$/;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGE_DATA_URL_LENGTH = 7 * 1024 * 1024;

export const SESSION_COOKIES = {
  public: 'cmpr_public_session',
  staff: 'cmpr_staff_session',
};

export function sessionCookieNameForPortal(portal) {
  return portal === 'staff' ? SESSION_COOKIES.staff : SESSION_COOKIES.public;
}

export function parseCookies(cookieHeader) {
  const result = {};
  if (typeof cookieHeader !== 'string' || !cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

export function buildSessionCookie(name, value, { maxAgeSeconds, secure = false } = {}) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/api',
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (Number.isFinite(maxAgeSeconds) && maxAgeSeconds >= 0) {
    parts.push(`Max-Age=${Math.floor(maxAgeSeconds)}`);
  }
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearSessionCookie(name, { secure = false } = {}) {
  return buildSessionCookie(name, '', { maxAgeSeconds: 0, secure });
}

export function generateLookupToken() {
  return randomBytes(24).toString('base64url');
}

export function hashLookupToken(token) {
  return createHash('sha256').update(String(token || '')).digest('hex');
}

function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

const normalizeIdentity = value => String(value || '').trim().toUpperCase().replace(/[\s-]/g, '');
const normalizeEmail = value => String(value || '').trim().toLowerCase();

// Verifies that the caller is authorized to view a registration application's status.
// Requires either a valid high-entropy lookupToken OR matching email + identityNumber.
export function verifyRegistrationStatusAccess(application, { lookupToken, email, identityNumber } = {}) {
  if (!application || typeof application !== 'object') return false;
  if (typeof lookupToken === 'string' && lookupToken.trim() && application.lookupTokenHash) {
    if (safeEqualString(hashLookupToken(lookupToken.trim()), application.lookupTokenHash)) {
      return true;
    }
  }
  const providedEmail = normalizeEmail(email);
  const providedId = normalizeIdentity(identityNumber);
  const storedEmail = normalizeEmail(application.email);
  const storedId = normalizeIdentity(application.identityNumber || application.nic);
  if (providedEmail && providedId && storedEmail && storedId) {
    return safeEqualString(providedEmail, storedEmail) && safeEqualString(providedId, storedId);
  }
  return false;
}

// Security headers equivalent to standard helmet defaults for an API server.
export function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  next();
}

// Strict CORS allowlist based on CORS_ORIGINS from server/.env.
export function createCorsMiddleware(allowedOrigins = []) {
  const allowed = new Set(allowedOrigins.map(origin => origin.trim()).filter(Boolean));
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader('Vary', 'Origin');
      if (allowed.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Content-Type,Authorization,X-File-Name,X-Requested-With,X-CMPR-Portal,X-Registration-Token',
        );
      } else if (req.method === 'OPTIONS') {
        return res.status(403).json({ error: 'Origin not allowed.' });
      }
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  };
}

// CSRF protection for state-changing requests authenticated via cookies.
// Allows requests whose Origin (or Referer origin) is in the CORS allowlist, or requests using Bearer auth.
export function createCsrfMiddleware(allowedOrigins = []) {
  const allowed = new Set(allowedOrigins.map(origin => origin.trim()).filter(Boolean));
  const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
  return (req, res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    const cookies = parseCookies(req.headers.cookie || '');
    const hasSessionCookie = Boolean(cookies[SESSION_COOKIES.public] || cookies[SESSION_COOKIES.staff]);
    if (!hasSessionCookie) return next();

    const origin = req.headers.origin;
    if (origin) {
      if (allowed.has(origin)) return next();
      return res.status(403).json({ error: 'Cross-site request blocked.' });
    }
    const referer = req.headers.referer;
    if (referer) {
      try {
        if (allowed.has(new URL(referer).origin)) return next();
      } catch {
        // invalid referer URL falls through to block
      }
      return res.status(403).json({ error: 'Cross-site request blocked.' });
    }
    if (req.headers['x-requested-with'] === 'XMLHttpRequest') return next();
    return res.status(403).json({ error: 'Cross-site request blocked.' });
  };
}

// Persistent MongoDB-backed rate limiter (survives server restarts).
// Uses a `rateLimits` collection with TTL index on `expiresAt`.
export function createRateLimiter({ windowMs, maxAttempts, getCollection }) {
  return {
    async isBlocked(key) {
      const col = getCollection();
      const doc = await col.findOne({ _id: key });
      if (!doc) return false;
      const cutoff = Date.now() - windowMs;
      const recent = (doc.attempts || []).filter(ts => ts > cutoff);
      return recent.length >= maxAttempts;
    },
    async recordFailure(key) {
      const col = getCollection();
      const now = Date.now();
      const cutoff = now - windowMs;
      const doc = await col.findOne({ _id: key });
      const recent = (doc?.attempts || []).filter(ts => ts > cutoff);
      recent.push(now);
      await col.replaceOne(
        { _id: key },
        { _id: key, attempts: recent, expiresAt: new Date(now + windowMs) },
        { upsert: true },
      );
      return recent.length;
    },
    async clear(key) {
      const col = getCollection();
      await col.deleteOne({ _id: key });
    },
  };
}

// Sniffs the real binary magic bytes of a base64 JPEG or PNG image.
export function detectBase64ImageType(base64Payload) {
  if (typeof base64Payload !== 'string' || base64Payload.length < 16) return null;
  const header = Buffer.from(base64Payload.slice(0, 24), 'base64');
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return 'image/jpeg';
  }
  if (header.length >= 8
    && header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  return null;
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Validates uploaded registration ID documents (slot names, size, format, and real magic bytes).
export function validateRegistrationDocuments(documents, expectedSlots = null) {
  if (!isObject(documents)) return false;
  const entries = Object.entries(documents);
  if (entries.length === 0 || entries.length > 2) return false;
  if (Array.isArray(expectedSlots) && expectedSlots.length > 0) {
    const keys = entries.map(([slot]) => slot);
    if (keys.length !== expectedSlots.length || !expectedSlots.every(slot => keys.includes(slot))) {
      return false;
    }
  }
  return entries.every(([slot, doc]) => {
    if (!ALLOWED_DOCUMENT_SLOTS.has(slot) || !isObject(doc)) return false;
    if (typeof doc.name !== 'string' || !doc.name.trim() || doc.name.length > 180) return false;
    if (typeof doc.type !== 'string' || typeof doc.dataUrl !== 'string') return false;
    if (doc.dataUrl.length > MAX_IMAGE_DATA_URL_LENGTH) return false;
    const match = IMAGE_DATA_URL_PATTERN.exec(doc.dataUrl);
    if (!match) return false;
    const declaredType = `image/${match[1]}`;
    const detectedType = detectBase64ImageType(match[2]);
    if (!detectedType || detectedType !== declaredType) return false;
    const approxBytes = Math.floor((match[2].length * 3) / 4);
    return approxBytes <= MAX_IMAGE_BYTES;
  });
}
