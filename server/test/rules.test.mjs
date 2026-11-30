import assert from 'node:assert/strict';
import * as r from '../src/complaintRules.js';
import {
  buildNextAccountId,
  checkDataWrite,
  mergePreservedCredentials,
  sanitizeRegistrationApplication,
  sanitizeUser,
  scopeDataForRole,
} from '../src/dataGuard.js';
import { checkOfficerStation } from '../src/officerVerification.js';
import { describeChanges } from '../src/auditDiff.js';
import { hashPassword, hashPasswordSync, isStrongStaffPassword, verifyPassword } from '../src/passwords.js';
import {
  createCorsMiddleware,
  createRateLimiter,
  detectBase64ImageType,
  securityHeaders,
  validateRegistrationDocuments,
} from '../src/security.js';

const A = role => ({ role, profile: { id: 'ADM-1' }, user: { id: 'ADM-1' } });
const admin = A('admin');
const stKU = { role: 'station', profile: { id: 'SA-KU', stationCode: 'kurunegala' }, user: { id: 'u1' } };
const stCO = { role: 'station', profile: { id: 'SA-CO', stationCode: 'colombo-fort' }, user: { id: 'u2' } };
const off1 = { role: 'officer', profile: { id: 'O-1', stationCode: 'kurunegala' }, user: { id: 'o1' } };
const off2 = { role: 'officer', profile: { id: 'O-2', stationCode: 'kurunegala' }, user: { id: 'o2' } };
const cit = { role: 'citizen', profile: { id: 'C-1' }, user: { id: 'C-1' } };
const cit2 = { role: 'citizen', profile: { id: 'C-2' }, user: { id: 'C-2' } };

let c = { id: 'CMP-1', citizenId: 'C-1', stationCode: 'kurunegala', off: null, status: 'Submitted', ev: [] };
// visibility BEFORE assignment
assert(r.canView(admin, c) && r.canView(cit, c) && r.canView(stKU, c));
assert(!r.canView(stCO, c), 'other station must not see');
assert(!r.canView(off1, c), 'officer must not see before assignment');
assert(!r.canView(cit2, c), 'other citizen must not see');

// assign
const plan = r.planAction(stKU, { ...c, status: 'Accepted' }, { action: 'assign', officerId: 'O-1' }, { id: 'O-1', name: 'Perera', active: true, stationCode: 'kurunegala' });
assert.equal(plan.status, 'Assigned');
assert.equal(plan.set.off, 'O-1');
assert(r.planAction(stKU, { ...c, status: 'Accepted' }, { action: 'assign' }, { id: 'O-9', name: 'X', stationCode: 'colombo-fort' }).error);
assert(r.planAction(stCO, { ...c, status: 'Accepted' }, { action: 'accept' }, null).error.status === 404, 'other station cannot act');

c = { ...c, off: 'O-1', status: 'Assigned' };
assert(r.canView(off1, c));
assert(!r.canView(off2, c), 'other officer must not see');

// filters
assert.deepEqual(r.listFilter(stKU), { stationCode: 'kurunegala' });
assert.deepEqual(r.listFilter(off1), { off: 'O-1' });

// citizen details per role
const d = r.buildCitizenDetails({ name: 'Kasun', tel: '077', addr: 'Kandy', district: 'Kandy', identityDocumentType: 'NIC', identityNumber: '2005', nic: '2005' }, { email: 'k@x.lk' });
let p = r.presentComplaint(c, stKU, d);
assert.equal(p.citizenInfo.email, 'k@x.lk');
assert.equal(p.citizenInfo.idNumber, '2005');
assert.equal(p.citizenInfo.addr, 'Kandy');
p = r.presentComplaint(c, off1, d);
assert.deepEqual(p.citizenInfo, { name: 'Kasun', tel: '077' });
assert(!('citizenId' in p));
p = r.presentComplaint(c, cit, d);
assert(!('citizenInfo' in p));
p = r.presentComplaint(c, admin, d);
assert.equal(p.citizenInfo.email, 'k@x.lk');

// evidence permissions
assert(r.canAddEvidence(cit, { ...c, status: 'Submitted' }) && !r.canAddEvidence(admin, c) && r.canAddEvidence(off1, c));
assert(!r.canAddEvidence(off2, c) && !r.canAddEvidence(stCO, c) && !r.canAddEvidence(off1, { ...c, status: 'Investigation Completed' }));

// file sniffing
assert.equal(r.detectEvidenceType(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)])), 'image/jpeg');
assert.equal(r.detectEvidenceType(Buffer.from('%PDF-1.7 hello world')), 'application/pdf');
assert.equal(r.detectEvidenceType(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(8)])), 'video/mp4');
assert.equal(r.detectEvidenceType(Buffer.from('<script>alert(1)</script>')), null, 'html/svg rejected');
assert.equal(r.cleanFileName('..%2F..%2Fevil.jpg', 'image/jpeg'), '....evil.jpg');

// new complaint validation
const ok = { title: 'Bike stolen', cat: 'Theft', incidentDistrict: 'Kandy', stationCode: 'kandy-x', incidentDate: '2026-11-20', incidentTime: '14:30', loc: 'Main St', desc: 'x'.repeat(30) };
assert(r.validateNewComplaint(ok, new Date('2026-11-24T05:00:00Z')).value);
assert(r.validateNewComplaint({ ...ok, incidentDate: '2027-01-01' }, new Date('2026-11-24T05:00:00Z')).error);
assert(r.validateNewComplaint({ ...ok, incidentDistrict: 'Narnia' }).error);
assert(r.validateNewComplaint({ ...ok, desc: 'short' }).error);

// workflow guards
assert(r.planAction(off1, { ...c, status: 'Under Investigation' }, { action: 'complete', note: 'done' }).status === 'Investigation Completed');
assert(r.planAction(off1, c, { action: 'close', note: 'x' }).error, 'officers cannot close');
assert(r.planAction(stKU, { ...c, status: 'Investigation Completed' }, { action: 'close' }).status === 'Resolved / Closed');
assert(r.planAction(cit, c, { action: 'accept' }).error.status === 403);

// ---------- NEW SECURITY TESTS: dataGuard (writes, notifications, registrations) ----------
const cur = {
  users: [
    { id: 'ADM-1', email: 'admin@police.lk', role: 'admin', profileId: 'ADM-1', active: true, passwordSalt: 's0', passwordHash: 'h0' },
    { id: 'u1', email: 'ku@police.lk', role: 'station', profileId: 'SA-KU', active: true, passwordSalt: 's1', passwordHash: 'h1' },
    { id: 'o1', email: 'off1@police.lk', role: 'officer', profileId: 'O-1', active: true, passwordSalt: 's2', passwordHash: 'h2' },
    { id: 'C-1', email: 'a@x', role: 'citizen', profileId: 'C-1', active: true, passwordSalt: 's3', passwordHash: 'h3' },
  ],
  administrators: [{ id: 'ADM-1', name: 'Super Admin' }],
  officers: [
    { id: 'O-1', name: 'P', stationCode: 'kurunegala', tel: '0771111111' },
    { id: 'O-9', name: 'Other', stationCode: 'colombo-fort', tel: '0772222222' },
  ],
  stations: [{ code: 'kurunegala', name: 'Kurunegala', district: 'Kurunegala', active: true }],
  citizens: [{ id: 'C-1', name: 'Kasun', identityNumber: '200012345678' }, { id: 'C-2', name: 'Nimal', identityNumber: '199912345678' }],
  accounts: [{ id: 'SA-KU', stationCode: 'kurunegala' }, { id: 'SA-CO', stationCode: 'colombo-fort' }],
  notifications: [
    { id: 'N-1', role: 'admin', m: 'Admin alert', read: false },
    { id: 'N-2', role: 'citizen', userId: 'C-1', m: 'Citizen alert', read: false },
  ],
  registrationApplications: [
    { id: 'APP-1', referenceNumber: 'REG-2026-00001', fullName: 'Imesh', identityNumber: '2005', status: 'Pending Review', passwordSalt: 'rs', passwordHash: 'rh' },
  ],
};
const clone = x => JSON.parse(JSON.stringify(x));

// Unauthenticated writes are ALWAYS rejected (even if payload is unchanged)
assert(checkDataWrite(null, cur, clone(cur)), 'unauthenticated write must be denied');

// Unauthenticated or non-admin cannot wipe notifications or registrationApplications
let bad = clone(cur);
bad.notifications = [];
assert(checkDataWrite(null, cur, bad), 'unauthenticated cannot wipe notifications');
assert(checkDataWrite(cit, cur, bad), 'citizen cannot wipe notifications');
assert.equal(checkDataWrite(admin, cur, bad), null, 'admin may modify notifications');

bad = clone(cur);
bad.registrationApplications = [];
assert(checkDataWrite(null, cur, bad), 'unauthenticated cannot wipe registrationApplications');
assert(checkDataWrite(cit, cur, bad), 'citizen cannot wipe registrationApplications');
assert(checkDataWrite(stKU, cur, bad), 'station cannot wipe registrationApplications');

// Non-admin can mark their own notification as read, but not another role's notification
let goodNotif = clone(cur);
goodNotif.notifications[1].read = true;
assert.equal(checkDataWrite(cit, cur, goodNotif), null, 'citizen can mark own notification read');
let badNotif = clone(cur);
badNotif.notifications[0].read = true;
assert(checkDataWrite(cit, cur, badNotif), 'citizen cannot mark admin notification read');

// Existing role write protections still hold
bad = clone(cur);
bad.users.push({ id: 'EVIL', role: 'admin', active: true });
assert(checkDataWrite(null, cur, bad) && checkDataWrite(cit, cur, bad) && checkDataWrite(admin, cur, bad) === null);
bad = clone(cur);
bad.officers[0].stationCode = 'colombo-fort';
assert(checkDataWrite(off1, cur, bad), 'officer cannot move station');
bad = clone(cur);
bad.officers[0].name = 'New';
assert.equal(checkDataWrite(off1, cur, bad), null, 'own profile edit ok');
bad = clone(cur);
bad.users[3].role = 'admin';
assert(checkDataWrite(cit, cur, bad), 'cannot escalate role');
bad = clone(cur);
bad.users[3].email = 'new@x';
assert.equal(checkDataWrite(cit, cur, bad), null);

// ---------- NEW SECURITY TESTS: scopeDataForRole & secret stripping ----------
assert.equal(scopeDataForRole(null, cur), null, 'unauthenticated gets null');

const adminData = scopeDataForRole(admin, cur);
assert(adminData.users.every(u => !('passwordHash' in u) && !('passwordSalt' in u) && u.hasPassword === true), 'admin users stripped of hashes');
assert(adminData.registrationApplications.every(a => !('passwordHash' in a) && !('passwordSalt' in a)), 'admin registrationApplications stripped of hashes');

const citData = scopeDataForRole(cit, cur);
assert.equal(citData.citizens.length, 1);
assert.equal(citData.citizens[0].id, 'C-1', 'citizen only sees own profile');
assert.equal(citData.users.length, 1);
assert.equal(citData.registrationApplications.length, 0, 'citizen sees no registration applications');
assert.equal(citData.administrators.length, 0);
assert.equal(citData.accounts.length, 0);
assert(citData.officers.every(o => !('tel' in o)), 'citizen does not see officer phone numbers');
assert(citData.notifications.every(n => n.role === 'citizen'), 'citizen only sees citizen notifications');

const stData = scopeDataForRole(stKU, cur);
assert.equal(stData.accounts.length, 1);
assert.equal(stData.accounts[0].id, 'SA-KU');
assert.equal(stData.officers.length, 1);
assert.equal(stData.officers[0].id, 'O-1', 'station only sees own station officers');
assert.equal(stData.citizens.length, 0, 'station does not get citizen dump');
assert.equal(stData.registrationApplications.length, 0);

const offData = scopeDataForRole(off1, cur);
assert.equal(offData.users.length, 1);
assert.equal(offData.users[0].id, 'o1');
assert.equal(offData.citizens.length, 0);
assert.equal(offData.accounts.length, 0);

// Sanitize & credential preservation
const strippedUser = sanitizeUser(cur.users[0]);
assert(!('passwordHash' in strippedUser) && !('passwordSalt' in strippedUser) && strippedUser.hasPassword === true);
const strippedApp = sanitizeRegistrationApplication(cur.registrationApplications[0]);
assert(!('passwordHash' in strippedApp) && !('passwordSalt' in strippedApp));
const merged = mergePreservedCredentials(cur, adminData);
assert.equal(merged.users[0].passwordHash, 'h0', 'preserved user password hash on admin save');
assert.equal(merged.registrationApplications[0].passwordHash, 'rh', 'preserved application password hash on admin save');

// ---------- NEW TESTS: Server-side Account ID generation ----------
assert.equal(buildNextAccountId([], 'Colombo', 'Homagama'), 'ColomboHomagama001');
assert.equal(buildNextAccountId(['ColomboHomagama001', 'ColomboHomagama002'], 'Colombo', 'Homagama'), 'ColomboHomagama003');
assert.equal(buildNextAccountId(['NuwaraEliyaDamStreet005'], 'Nuwara Eliya', 'Dam Street'), 'NuwaraEliyaDamStreet006');

// ---------- NEW TESTS: Server-side PBKDF2 passwords ----------
const hashed = await hashPassword('Police@2026');
assert(hashed.passwordSalt.length === 32 && hashed.passwordHash.length === 64);
assert.equal(await verifyPassword('Police@2026', hashed), true);
assert.equal(await verifyPassword('WrongPass@1', hashed), false);
const syncHashed = hashPasswordSync('SyncPass#99');
assert.equal(await verifyPassword('SyncPass#99', syncHashed), true);
assert.equal(isStrongStaffPassword('Police@2026'), true);
assert.equal(isStrongStaffPassword('weakpass'), false);
assert.equal(isStrongStaffPassword('No Space@1'), false);

// ---------- NEW TESTS: Security headers, CORS, Rate limiter, Document magic bytes ----------
const headers = {};
let nextCalled = false;
securityHeaders(
  { secure: true, headers: {} },
  { setHeader: (k, v) => { headers[k] = v; } },
  () => { nextCalled = true; },
);
assert(nextCalled);
assert.equal(headers['X-Content-Type-Options'], 'nosniff');
assert.equal(headers['X-Frame-Options'], 'DENY');
assert(headers['Strict-Transport-Security'].includes('max-age='));

const cors = createCorsMiddleware(['http://localhost:5173']);
const corsHeaders = {};
let corsNext = false;
cors(
  { method: 'GET', headers: { origin: 'http://localhost:5173' } },
  { setHeader: (k, v) => { corsHeaders[k] = v; } },
  () => { corsNext = true; },
);
assert(corsNext && corsHeaders['Access-Control-Allow-Origin'] === 'http://localhost:5173');

let blockedStatus = 0;
cors(
  { method: 'OPTIONS', headers: { origin: 'https://evil.example' } },
  { setHeader: () => {}, status: code => { blockedStatus = code; return { json: () => {} }; } },
  () => {},
);
assert.equal(blockedStatus, 403, 'disallowed CORS preflight rejected');

// Persistent rate limiter logic (tested with in-memory Mongo-like mock collection)
const rateDocs = new Map();
const mockRateCol = {
  findOne: async ({ _id }) => rateDocs.get(_id) || null,
  replaceOne: async ({ _id }, doc) => { rateDocs.set(_id, doc); },
  deleteOne: async ({ _id }) => { rateDocs.delete(_id); },
};
const limiter = createRateLimiter({ windowMs: 60000, maxAttempts: 3, getCollection: () => mockRateCol });
assert.equal(await limiter.isBlocked('k1'), false);
await limiter.recordFailure('k1');
await limiter.recordFailure('k1');
assert.equal(await limiter.isBlocked('k1'), false);
await limiter.recordFailure('k1');
assert.equal(await limiter.isBlocked('k1'), true);
await limiter.clear('k1');
assert.equal(await limiter.isBlocked('k1'), false);

// Registration document magic-byte validation
const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]).toString('base64');
const fakeHtml = Buffer.from('<script>alert(1)</script>').toString('base64');
assert.equal(detectBase64ImageType(fakeJpeg), 'image/jpeg');
assert.equal(detectBase64ImageType(fakeHtml), null);
assert.equal(
  validateRegistrationDocuments({ licence: { name: 'dl.jpg', type: 'image/jpeg', dataUrl: `data:image/jpeg;base64,${fakeJpeg}` } }, ['licence']),
  true,
);
assert.equal(
  validateRegistrationDocuments({ licence: { name: 'evil.jpg', type: 'image/jpeg', dataUrl: `data:image/jpeg;base64,${fakeHtml}` } }, ['licence']),
  false,
  'spoofed dataUrl with HTML bytes must be rejected',
);
assert.equal(
  validateRegistrationDocuments({ evilSlot: { name: 'dl.jpg', type: 'image/jpeg', dataUrl: `data:image/jpeg;base64,${fakeJpeg}` } }, ['licence']),
  false,
  'invalid slot name must be rejected',
);

// ---------- Existing officer verification & auditDiff tests ----------
const stn = { stationCode: 'KUR', station: 'Kurunegala' };
assert.deepEqual(checkOfficerStation({ id: '8012', name: 'Dharme', rank: 'Sergeant', stationCode: 'KUR' }, stn).officer, { id: '8012', name: 'Dharme', rank: 'Sergeant' });
assert.equal(checkOfficerStation({ id: '8005', name: 'Weera', stationCode: 'CFT' }, stn).error.status, 403, 'other station refused');
assert.equal(checkOfficerStation({ id: '1', name: 'X', stationCode: 'KUR', active: false }, stn).error.status, 401, 'inactive officer refused');
assert.equal(checkOfficerStation(null, stn).error.status, 401);
assert.equal(checkOfficerStation({ id: '1', stationCode: 'KUR' }, {}).error.status, 403, 'station without code refused');

const E = { users: [], officers: [], accounts: [], citizens: [], administrators: [], stations: [], registrationApplications: [] };
const adminActor = { userId: 'a', user: 'admin@police.lk', userName: 'Admin', role: 'Super Administrator', profileCollection: 'administrators', profileId: 'a' };
const officerActor = { userId: 'O-1', user: 'O-1', userName: 'Dharme', role: 'Police Officer', profileCollection: 'officers', profileId: 'O-1' };
let ad = describeChanges(E, { ...E, accounts: [{ id: 'SA-KU', station: 'Kurunegala', stationCode: 'KUR' }] }, adminActor);
assert.equal(ad[0].action, 'Station account created');
assert.equal(ad[0].user, 'admin@police.lk');
ad = describeChanges(E, { ...E, officers: [{ id: 'O-1', name: 'Dharme', station: 'K', stationCode: 'KUR' }] }, adminActor);
assert.equal(ad[0].action, 'Police officer created');
const o1 = { id: 'O-1', name: 'Dharme', tel: '1', station: 'K', stationCode: 'KUR', active: true };
ad = describeChanges({ ...E, officers: [o1] }, { ...E, officers: [{ ...o1, name: 'Dharme P', tel: '2' }] }, officerActor);
assert.equal(ad.length, 1);
assert.equal(ad[0].action, 'Profile updated');
assert.equal(ad[0].desc, 'Officer Dharme P: changed name, phone');
const u1 = { id: 'O-1', email: 'a@x', role: 'officer', profileId: 'O-1', active: true, passwordHash: 'h1', passwordSalt: 's' };
ad = describeChanges({ ...E, officers: [o1], users: [u1] }, { ...E, officers: [o1], users: [{ ...u1, email: 'b@x', passwordHash: 'h2' }] }, officerActor);
assert.deepEqual(ad.map(x => x.action), ['Email changed', 'Password changed']);
assert(!JSON.stringify(ad).includes('b@x'), 'new email text is not written to the log');
assert.equal(describeChanges({ ...E, officers: [o1] }, { ...E, officers: [o1] }, officerActor).length, 0, 'no change -> no entry');
const app0 = { id: 'APP-1', referenceNumber: 'REG-1', applicantId: 'AP-1', fullName: 'Imesh', identityNumber: '2005', status: 'Pending Review' };
ad = describeChanges({ ...E, registrationApplications: [app0] }, { ...E, registrationApplications: [{ ...app0, status: 'Approved' }] }, adminActor);
assert.equal(ad[0].action, 'Registration approved');
ad = describeChanges(E, { ...E, registrationApplications: [app0] }, null);
assert.equal(ad[0].user, '2005');
assert.equal(ad[0].role, 'Citizen Applicant');

console.log('ALL RULE & SECURITY TESTS PASSED');

// =============================================================================
// SECURITY REMEDIATION TESTS (HIGH & MEDIUM VULNERABILITY FIXES)
// =============================================================================
import { canAccessNotification } from '../src/dataGuard.js';
import { validateSessionOfficer } from '../src/officerVerification.js';
import { isStrongCitizenPassword } from '../src/passwords.js';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  createCsrfMiddleware,
  generateLookupToken,
  hashLookupToken,
  parseCookies,
  SESSION_COOKIES,
  verifyRegistrationStatusAccess,
} from '../src/security.js';

// 1. HIGH: Cross-station & cross-user notification isolation (fail-closed)
const notifData = {
  ...cur,
  notifications: [
    { id: 'N-ADM', role: 'admin', m: 'Admin alert', read: false },
    { id: 'N-KU', role: 'station', stationCode: 'kurunegala', complaintId: 'CMP-1', m: 'Kurunegala complaint', read: false },
    { id: 'N-CO', role: 'station', stationCode: 'colombo-fort', complaintId: 'CMP-2', m: 'Colombo complaint', read: false },
    { id: 'N-LEGACY-UNSCOPED', role: 'station', complaintId: 'CMP-3', m: 'Unscoped station alert', read: false },
    { id: 'N-OFF1', role: 'officer', userId: 'O-1', m: 'Assigned to O-1', read: false },
    { id: 'N-OFF2', role: 'officer', userId: 'O-2', m: 'Assigned to O-2', read: false },
    { id: 'N-CIT1', role: 'citizen', userId: 'C-1', m: 'Citizen 1 alert', read: false },
    { id: 'N-CIT2', role: 'citizen', userId: 'C-2', m: 'Citizen 2 alert', read: false },
    { id: 'N-CIT-UNSCOPED', role: 'citizen', m: 'Unscoped citizen alert', read: false },
  ],
};

assert.equal(canAccessNotification(stKU, notifData.notifications[1]), true, 'station sees own stationCode notification');
assert.equal(canAccessNotification(stKU, notifData.notifications[2]), false, 'station must NOT see another station notification');
assert.equal(canAccessNotification(stKU, notifData.notifications[3]), false, 'station must NOT see unscoped station notification (fail-closed)');
assert.equal(canAccessNotification(stCO, notifData.notifications[1]), false, 'Colombo station must NOT see Kurunegala notification');
assert.equal(canAccessNotification(off1, notifData.notifications[4]), true);
assert.equal(canAccessNotification(off1, notifData.notifications[5]), false, 'officer must NOT see other officer notification');
assert.equal(canAccessNotification(cit, notifData.notifications[6]), true);
assert.equal(canAccessNotification(cit, notifData.notifications[7]), false, 'citizen must NOT see other citizen notification');
assert.equal(canAccessNotification(cit, notifData.notifications[8]), false, 'citizen must NOT see unscoped citizen notification');

const scopedKU = scopeDataForRole(stKU, notifData);
assert.deepEqual(scopedKU.notifications.map(n => n.id), ['N-KU'], 'Kurunegala station receives ONLY Kurunegala notifications');
const scopedCO = scopeDataForRole(stCO, notifData);
assert.deepEqual(scopedCO.notifications.map(n => n.id), ['N-CO'], 'Colombo station receives ONLY Colombo notifications');

// Station A cannot mark Station B's notification as read via PUT /api/data
const crossStationWrite = clone(notifData);
crossStationWrite.notifications[2].read = true;
assert(checkDataWrite(stKU, notifData, crossStationWrite), 'station A must not mark station B notification as read');
const ownStationWrite = clone(notifData);
ownStationWrite.notifications[1].read = true;
assert.equal(checkDataWrite(stKU, notifData, ownStationWrite), null, 'station A may mark own notification as read');

// 2. HIGH: Registration status lookup verification & lookupTokenHash stripping
const lookupToken = generateLookupToken();
assert(lookupToken.length >= 32, 'lookup token must be high entropy');
const regApp = {
  id: 'APP-SEC-1',
  referenceNumber: 'REG-2026-00001',
  email: 'citizen@example.lk',
  identityNumber: '200012345678',
  status: 'Rejected',
  passwordSalt: 's',
  passwordHash: 'h',
  lookupTokenHash: hashLookupToken(lookupToken),
};

assert.equal(verifyRegistrationStatusAccess(regApp, {}), false, 'reference number alone must NOT grant status access');
assert.equal(verifyRegistrationStatusAccess(regApp, { lookupToken: 'wrong-token' }), false, 'invalid token must be rejected');
assert.equal(verifyRegistrationStatusAccess(regApp, { email: 'citizen@example.lk' }), false, 'email alone without identityNumber must be rejected');
assert.equal(verifyRegistrationStatusAccess(regApp, { identityNumber: '200012345678' }), false, 'identityNumber alone without email must be rejected');
assert.equal(verifyRegistrationStatusAccess(regApp, { email: 'citizen@example.lk', identityNumber: '999999999V' }), false, 'mismatched identityNumber must be rejected');
assert.equal(verifyRegistrationStatusAccess(regApp, { lookupToken }), true, 'valid lookupToken grants status access');
assert.equal(verifyRegistrationStatusAccess(regApp, { email: '  CITIZEN@EXAMPLE.LK ', identityNumber: '2000-1234-5678' }), true, 'matching normalized email + identityNumber grants status access');

const sanitizedRegApp = sanitizeRegistrationApplication(regApp);
assert(!('lookupTokenHash' in sanitizedRegApp), 'lookupTokenHash must be stripped before sending to browsers');
assert(!('passwordHash' in sanitizedRegApp) && !('passwordSalt' in sanitizedRegApp));
const preservedReg = mergePreservedCredentials(
  { users: [], registrationApplications: [regApp] },
  { users: [], registrationApplications: [sanitizedRegApp] },
);
assert.equal(preservedReg.registrationApplications[0].lookupTokenHash, regApp.lookupTokenHash, 'lookupTokenHash preserved on admin save');

// 3. MEDIUM: Live station officer session re-validation (deactivation & transfer)
const sessionOfficer = { id: 'O-1', name: 'Dharme', rank: 'Sergeant', verifiedAt: new Date() };
const liveProfileOk = { id: 'O-1', name: 'Dharme', rank: 'Sergeant', stationCode: 'KUR', active: true };
const liveUserOk = { id: 'u-o1', role: 'officer', profileId: 'O-1', active: true };
assert.equal(validateSessionOfficer(sessionOfficer, liveProfileOk, liveUserOk, stn).valid, true, 'active officer at same station remains valid');
assert.equal(validateSessionOfficer(sessionOfficer, { ...liveProfileOk, active: false }, liveUserOk, stn).valid, false, 'deactivated officer profile must be rejected immediately');
assert.equal(validateSessionOfficer(sessionOfficer, liveProfileOk, { ...liveUserOk, active: false }, stn).valid, false, 'deactivated officer user must be rejected immediately');
assert.equal(validateSessionOfficer(sessionOfficer, { ...liveProfileOk, stationCode: 'CFT' }, liveUserOk, stn).valid, false, 'officer transferred to another station must be rejected immediately');
assert.equal(validateSessionOfficer(sessionOfficer, null, liveUserOk, stn).valid, false, 'deleted officer must be rejected immediately');
assert.equal(validateSessionOfficer(null, liveProfileOk, liveUserOk, stn).valid, false, 'missing session officer must be rejected');

// 4. MEDIUM: Citizen password policy strengthening
assert.equal(isStrongCitizenPassword('password'), false, 'lowercase-only 8-char password must be rejected');
assert.equal(isStrongCitizenPassword('12345678'), false, 'digits-only password must be rejected');
assert.equal(isStrongCitizenPassword('Pass 1234'), false, 'password with spaces must be rejected');
assert.equal(isStrongCitizenPassword('Short1A'), false, 'password shorter than 8 chars must be rejected');
assert.equal(isStrongCitizenPassword('Citizen2026'), false, 'password without special character must be rejected');
assert.equal(isStrongCitizenPassword('Citizen@2026'), true, 'strong 6-rule citizen password accepted');

// 5. MEDIUM: HttpOnly session cookies, CORS credentials, and CSRF protection
const cookieStr = buildSessionCookie(SESSION_COOKIES.staff, 'tok_abc123', { maxAgeSeconds: 3600, secure: true });
assert(cookieStr.includes('HttpOnly'), 'session cookie must be HttpOnly');
assert(cookieStr.includes('SameSite=Lax'), 'session cookie must set SameSite=Lax');
assert(cookieStr.includes('Path=/api'), 'session cookie must scope Path=/api');
assert(cookieStr.includes('Secure'), 'session cookie must set Secure on HTTPS/prod');
assert(cookieStr.includes('Max-Age=3600'));
const clearCookieStr = buildClearSessionCookie(SESSION_COOKIES.staff, { secure: true });
assert(clearCookieStr.includes('Max-Age=0') && clearCookieStr.includes('HttpOnly'));
assert.deepEqual(parseCookies('cmpr_staff_session=abc; theme=dark'), { cmpr_staff_session: 'abc', theme: 'dark' });

const corsCredHeaders = {};
cors(
  { method: 'GET', headers: { origin: 'http://localhost:5173' } },
  { setHeader: (k, v) => { corsCredHeaders[k] = v; } },
  () => {},
);
assert.equal(corsCredHeaders['Access-Control-Allow-Credentials'], 'true', 'CORS must allow credentials for allowed origins');

const csrf = createCsrfMiddleware(['http://localhost:5173', 'http://localhost:5174']);
let csrfAllowed = false;
csrf(
  { method: 'POST', headers: { cookie: 'cmpr_staff_session=abc', origin: 'http://localhost:5174' } },
  { status: () => ({ json: () => {} }) },
  () => { csrfAllowed = true; },
);
assert.equal(csrfAllowed, true, 'same-origin / allowed Origin POST with cookie is allowed');

let csrfBlockedStatus = 0;
csrf(
  { method: 'POST', headers: { cookie: 'cmpr_staff_session=abc', origin: 'https://attacker.example' } },
  { status: code => { csrfBlockedStatus = code; return { json: () => {} }; } },
  () => {},
);
assert.equal(csrfBlockedStatus, 403, 'cross-site POST with session cookie and disallowed Origin must be blocked');

let csrfNoOriginBlocked = 0;
csrf(
  { method: 'DELETE', headers: { cookie: 'cmpr_public_session=abc' } },
  { status: code => { csrfNoOriginBlocked = code; return { json: () => {} }; } },
  () => {},
);
assert.equal(csrfNoOriginBlocked, 403, 'cookie-authenticated DELETE without Origin/Referer/X-Requested-With must be blocked');

let csrfGetAllowed = false;
csrf(
  { method: 'GET', headers: { cookie: 'cmpr_public_session=abc', origin: 'https://attacker.example' } },
  { status: () => ({ json: () => {} }) },
  () => { csrfGetAllowed = true; },
);
assert.equal(csrfGetAllowed, true, 'safe GET requests pass CSRF middleware');

console.log('ALL SECURITY REMEDIATION TESTS PASSED');
