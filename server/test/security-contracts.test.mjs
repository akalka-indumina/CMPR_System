import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const read = rel => readFileSync(resolve(root, rel), 'utf8');

const indexJs = read('server/src/index.js');
const authJs = read('server/src/auth.js');
const adminRoutesJs = read('server/src/adminRoutes.js');
const complaintRoutesJs = read('server/src/complaintRoutes.js');
const apiJs = read('CMPR_System web/src/lib/api.js');
const appJsx = read('CMPR_System web/src/App.jsx');
const appDataJs = read('CMPR_System web/src/lib/appData.js');

// 1. POST /api/documents/:id must require admin authentication
assert(
  /app\.post\(\s*'\/api\/documents\/:id'\s*,\s*requireAuth\(\['admin'\]\)/.test(indexJs),
  'POST /api/documents/:id must enforce requireAuth([admin])',
);

// 2. CSRF middleware must be registered in index.js
assert(
  indexJs.includes('app.use(createCsrfMiddleware(config.corsOrigins))'),
  'CSRF middleware must be active on Express app',
);

// 3. Station notifications in complaintRoutes.js must include stationCode
const stationNotifCalls = [...complaintRoutesJs.matchAll(/createNotification\(\{[\s\S]*?\}\)/g)]
  .map(m => m[0])
  .filter(call => /role:\s*'station'/.test(call));
assert(stationNotifCalls.length >= 2, 'expected at least 2 station notification calls');
for (const call of stationNotifCalls) {
  assert(/stationCode:/.test(call), `station notification missing stationCode: ${call}`);
}

// 4. Evidence download must use attachment disposition and sandbox CSP
assert(
  complaintRoutesJs.includes("'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(doc.name)}`"),
  'evidence endpoint must send Content-Disposition: attachment',
);
assert(
  complaintRoutesJs.includes("'Content-Security-Policy': \"default-src 'none'; sandbox\""),
  'evidence endpoint must send sandbox CSP',
);

// 5. Admin password reset & deactivation must revoke sessions & clear verified station officer sessions
assert(
  adminRoutesJs.includes('await revokeUserSessions(existingUser.id)'),
  'adminRoutes must revoke user sessions on password reset / deactivation',
);
assert(
  adminRoutesJs.includes('await clearVerifiedOfficerSessions(id)'),
  'adminRoutes must clear verified officer sessions on officer deactivation / transfer / password reset',
);

// 6. Registration rate limiter must record attempt BEFORE DB duplicate checks
const regRouteStart = adminRoutesJs.indexOf("appRouter.post('/registrations'");
const regRouteBody = adminRoutesJs.slice(regRouteStart, regRouteStart + 3500);
const recordIdx = regRouteBody.indexOf('await registrationLimiter.recordFailure(rateKey)');
const dupCheckIdx = regRouteBody.indexOf("col('users').findOne");
assert(recordIdx > 0 && dupCheckIdx > 0 && recordIdx < dupCheckIdx, 'registrationLimiter.recordFailure must run before DB duplicate lookups');
assert(
  indexJs.includes("req.method === 'POST' && req.path === '/api/registrations'"),
  'registration uploads must bypass the default JSON body limit',
);
assert(
  adminRoutesJs.includes("appRouter.post('/registrations', express.json({ limit: '20mb' })"),
  'registration uploads must use the route-specific 20 MB JSON limit',
);

// 7. Registration status routes must be rate-limited and verified
assert(adminRoutesJs.includes("appRouter.post('/registrations/status'"), 'verified POST /registrations/status route must exist');
assert(adminRoutesJs.includes('registrationStatusLimiter.isBlocked'), 'registration status lookup must be rate-limited');
assert(adminRoutesJs.includes('verifyRegistrationStatusAccess('), 'registration status lookup must verify caller');

// 8. auth.js must set HttpOnly cookie on login, clear on logout, and re-validate live officer in authenticate()
assert(authJs.includes('buildSessionCookie('), 'login must issue HttpOnly session cookie');
assert(authJs.includes('buildClearSessionCookie('), 'logout must clear session cookie');
assert(authJs.includes('validateSessionOfficer('), 'authenticate() must re-validate verified officer against live DB');

// 9. Frontend must NOT store session tokens in sessionStorage/localStorage and must use credentials: 'include'
assert(!appJsx.includes('sessionStorage.setItem'), 'App.jsx must not store session tokens in sessionStorage');
assert(!apiJs.includes('Authorization: `Bearer'), 'api.js must use HttpOnly cookies rather than JS-held Bearer tokens');
assert(apiJs.includes("credentials: 'include'"), 'api.js must send credentials: include');
assert(appDataJs.includes("credentials: 'include'"), 'appData.js must send credentials: include');
assert(!apiJs.includes("window.open('', '_blank')"), 'openEvidence must not open untrusted blobs in a same-origin tab');


// 10. All password-setting forms & CLI enforce 6-rule strong passwords + PasswordStrength meter
const registerJsx = read('CMPR_System web/src/features/auth/Register.jsx');
const createAdminJs = read('server/src/createAdmin.js');
assert(registerJsx.includes("import { PasswordStrength } from '../../components/ui/PasswordStrength';"), 'Register.jsx must import PasswordStrength');
assert(registerJsx.includes('<${PasswordStrength} value=${form.password}/>'), 'Register.jsx must render PasswordStrength meter');
assert(registerJsx.includes('checkPassword(form.password).strong'), 'Register.jsx must enforce 6-rule strong password check');
assert(createAdminJs.includes('isStrongPassword(password)'), 'createAdmin.js must enforce strong password policy');
assert(authJs.includes('isStrongPassword(newPassword)'), 'auth.js change-password must enforce unified strong password policy');

console.log('ALL SECURITY CONTRACT TESTS PASSED');
