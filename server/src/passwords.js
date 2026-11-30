// passwords.js - single source of truth for PBKDF2 password hashing, verification, and strength checks.
// Pure Node crypto (no database imports), so it is shared by auth, routes, CLI scripts, and tests.
import { pbkdf2, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const pbkdf2Async = promisify(pbkdf2);

const parsedIterations = Number.parseInt(String(process.env.HASH_ITERATIONS || '120000'), 10);
export const HASH_ITERATIONS = Number.isFinite(parsedIterations) && parsedIterations >= 100000
  ? parsedIterations
  : 120000;

export async function hashPassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password must be a non-empty string.');
  }
  const salt = randomBytes(16);
  const hash = await pbkdf2Async(password, salt, HASH_ITERATIONS, 32, 'sha256');
  return {
    passwordSalt: salt.toString('hex'),
    passwordHash: hash.toString('hex'),
  };
}

export function hashPasswordSync(password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password must be a non-empty string.');
  }
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(password, salt, HASH_ITERATIONS, 32, 'sha256');
  return {
    passwordSalt: salt.toString('hex'),
    passwordHash: hash.toString('hex'),
  };
}

export async function verifyPassword(password, record) {
  if (typeof password !== 'string' || !record?.passwordSalt || !record?.passwordHash) return false;
  try {
    const salt = Buffer.from(record.passwordSalt, 'hex');
    const expected = Buffer.from(record.passwordHash, 'hex');
    if (salt.length === 0 || expected.length !== 32) return false;
    const hash = await pbkdf2Async(password, salt, HASH_ITERATIONS, 32, 'sha256');
    return expected.length === hash.length && timingSafeEqual(hash, expected);
  } catch {
    return false;
  }
}

export const STRONG_PASSWORD_ERROR = 'Password must be at least 8 characters with uppercase, lowercase, a number, a special character, and no spaces.';

// Unified 6-rule strong password policy enforced across ALL roles (citizens, officers, stations, admins).
export function isStrongPassword(password) {
  return typeof password === 'string'
    && password.length >= 8
    && /[A-Z]/.test(password)
    && /[a-z]/.test(password)
    && /\d/.test(password)
    && /[^A-Za-z0-9\s]/.test(password)
    && !/\s/.test(password);
}

export const isStrongStaffPassword = isStrongPassword;
export const isStrongCitizenPassword = isStrongPassword;
