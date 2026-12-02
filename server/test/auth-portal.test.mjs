import assert from 'node:assert/strict';
import { extractSessionToken } from '../src/auth.js';
import { SESSION_COOKIES } from '../src/security.js';

const request = (portal, cookie) => ({
  headers: {
    'x-cmpr-portal': portal,
    cookie,
  },
});

assert.equal(
  extractSessionToken(request('public', `${SESSION_COOKIES.staff}=staff-token`)),
  null,
  'public portal requests must not fall back to staff sessions',
);
assert.equal(
  extractSessionToken(request('public', `${SESSION_COOKIES.public}=public-token; ${SESSION_COOKIES.staff}=staff-token`)),
  'public-token',
  'public portal requests must use their public session when both cookies exist',
);
assert.equal(
  extractSessionToken(request('staff', `${SESSION_COOKIES.public}=public-token; ${SESSION_COOKIES.staff}=staff-token`)),
  'staff-token',
  'staff portal requests must use their staff session',
);

console.log('ALL PORTAL SESSION TESTS PASSED');
