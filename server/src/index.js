// index.js - starts the Express server and defines the URLs ("routes") React talks to.
import express from 'express';
import { config } from './config.js';
import { closeDb, connectDb, getDb } from './db.js';
import { createServerLogWriter } from './serverLog.js';
import {
  deleteDocuments, getDocuments, initialize, readAll, saveAll, saveDocuments, validateData,
} from './store.js';
import { authRouter, requireAuth } from './auth.js';
import { complaintRouter } from './complaintRoutes.js';
import { appRouter } from './adminRoutes.js';
import { checkDataWrite, mergePreservedCredentials, scopeDataForRole } from './dataGuard.js';
import { actorFromAuth, importLegacyAudit, listAudit, logMany, verifyChain } from './auditLog.js';
import { describeChanges } from './auditDiff.js';
import { PROFILE_COLLECTIONS } from './roles.js';
import {
  createCorsMiddleware, createCsrfMiddleware, createRateLimiter, securityHeaders, validateRegistrationDocuments,
} from './security.js';

const app = express();
const serverLog = createServerLogWriter(() => getDb().collection('serverLogs'));
app.disable('x-powered-by');
app.use(securityHeaders);
app.use((req, res, next) => {
  const startedAt = Date.now();
  const requestPath = req.originalUrl.split('?')[0];
  const clientIp = req.ip || req.socket.remoteAddress || '';
  res.once('finish', () => {
    serverLog.append({
      eventType: 'http_request',
      method: req.method,
      path: requestPath,
      status: res.statusCode,
      durationMs: Date.now() - startedAt,
      actorId: req.auth?.user?.id || '',
      actorRole: req.auth?.role || '',
      errorType: req.serverLogErrorType || '',
      clientIp,
    }).catch(error => console.error('Server log could not be written:', error.message));
  });
  next();
});
app.use(createCorsMiddleware(config.corsOrigins));
app.use(createCsrfMiddleware(config.corsOrigins));
const defaultJsonParser = express.json({ limit: '2mb' });
app.use((req, res, next) => {
  const registrationUpload = req.method === 'POST' && req.path === '/api/registrations';
  const documentUpload = req.method === 'POST' && /^\/api\/documents\/[^/]+$/.test(req.path);
  if (registrationUpload || documentUpload) return next();
  return defaultJsonParser(req, res, next);
});

// Express 4 needs this small helper so errors inside async routes reach our error handler.
const route = handler => (req, res, next) => handler(req, res, next).catch(next);
const fail = (res, status, message) => res.status(status).json({ error: message });

// --- Check that the server is alive: open http://localhost:<PORT>/api/health ---
app.get('/api/health', (req, res) => res.json({ ok: true, version: config.appVersion }));

// --- Login / logout / password change (sessions & rate limits stored in MongoDB) ---
app.use('/api/auth', authRouter);

// --- Complaints (role-filtered) and their evidence files ---
app.use('/api/complaints', complaintRouter);

// --- Per-record routes (settings, station accounts, officers, stations, profile, notifications, registrations) ---
app.use('/api', appRouter);

// --- App data (authenticated, role-scoped, password hashes always stripped) ---
app.get('/api/data', requireAuth(), route(async (req, res) => {
  const data = await readAll();
  if (!data) return fail(res, 404, 'Database is empty.');
  const scoped = scopeDataForRole(req.auth, data);
  res.json({ data: scoped });
}));

app.post('/api/data', requireAuth(['admin']), route(async (req, res) => {
  const problem = validateData(req.body?.data);
  if (problem) return fail(res, 400, problem);
  const initialized = await initialize(req.body.data);
  res.json({ data: scopeDataForRole(req.auth, initialized) });
}));

// One save at a time, so the "what changed" comparison below is always against the latest saved data.
let saveLock = Promise.resolve();
const exclusive = task => { const run = saveLock.then(task); saveLock = run.catch(() => {}); return run; };

app.put('/api/data', requireAuth(['admin']), route(async (req, res) => {
  const result = await exclusive(async () => {
    const current = await readAll();
    const merged = current ? mergePreservedCredentials(current, req.body?.data) : req.body?.data;
    const problem = validateData(merged);
    if (problem) return { status: 400, error: problem };
    const denied = current ? checkDataWrite(req.auth, current, merged) : null;
    if (denied) return { status: 403, error: denied };
    await saveAll(merged);
    if (current) {
      const actor = {
        ...actorFromAuth(req.auth),
        profileCollection: PROFILE_COLLECTIONS[req.auth.role],
        profileId: req.auth.profile.id,
      };
      await logMany(describeChanges(current, merged, actor));
    }
    return { data: scopeDataForRole(req.auth, merged) };
  });
  if (result.error) return fail(res, result.status, result.error);
  res.json({ data: result.data });
}));

// --- Audit log: Super Administrator can only READ it ---
app.get('/api/audit', requireAuth(['admin']), route(async (req, res) => {
  res.json({ logs: await listAudit() });
}));
app.get('/api/audit/verify', requireAuth(['admin']), route(async (req, res) => {
  res.json(await verifyChain());
}));

// --- ID document photos sent with a citizen registration (admin-only access) ---
const ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const documentUploadLimiter = createRateLimiter({
  windowMs: config.rateLimitWindowMs,
  maxAttempts: 20,
  getCollection: () => getDb().collection('rateLimits'),
});

app.get('/api/documents/:id', requireAuth(['admin']), route(async (req, res) => {
  if (!ID_PATTERN.test(req.params.id)) return fail(res, 400, 'Invalid application ID.');
  const documents = await getDocuments(req.params.id);
  if (!documents) return fail(res, 404, 'Registration documents are not available.');
  res.json({ documents });
}));

// Public registration uploads documents atomically inside POST /api/registrations.
// Direct POST /api/documents/:id is restricted to authenticated Super Administrators only.
app.post('/api/documents/:id', requireAuth(['admin']), express.json({ limit: '20mb' }), route(async (req, res) => {
  if (!ID_PATTERN.test(req.params.id)) return fail(res, 400, 'Invalid application ID.');
  const rateKey = `doc|${req.ip}|${req.auth.user.id}`;
  if (await documentUploadLimiter.isBlocked(rateKey)) {
    return fail(res, 429, 'Too many upload attempts. Please try again later.');
  }
  const application = await getDb().collection('registrationApplications').findOne({ _id: req.params.id });
  if (!application || !['Pending Review', 'Resubmitted'].includes(application.status)) {
    await documentUploadLimiter.recordFailure(rateKey);
    return fail(res, 404, 'Pending registration application not found.');
  }
  if (!validateRegistrationDocuments(req.body?.documents, application.documentSlots)) {
    await documentUploadLimiter.recordFailure(rateKey);
    return fail(res, 400, 'Invalid registration document payload.');
  }
  if (await getDocuments(req.params.id)) {
    return fail(res, 409, 'Documents were already uploaded for this application.');
  }
  await saveDocuments(req.params.id, req.body.documents);
  res.json({ saved: true });
}));

app.delete('/api/documents/:id', requireAuth(['admin']), route(async (req, res) => {
  if (!ID_PATTERN.test(req.params.id)) return fail(res, 400, 'Invalid application ID.');
  await deleteDocuments(req.params.id);
  res.json({ deleted: true });
}));

app.use('/api', (req, res) => fail(res, 404, 'Unknown API route.'));

// --- Any error ends up here ---
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error('Request failed:', err.message);
  req.serverLogErrorType = err.name || 'Error';
  fail(res, err.status || 500, err.status === 413 ? 'Request is too large.' : 'Server error.');
});

try {
  await connectDb(config.mongodbUri, config.mongodbDb);
  console.log(`Connected to MongoDB (database "${config.mongodbDb}")`);
  const db = getDb();
  await Promise.all([
    db.collection('complaints').createIndex({ stationCode: 1 }),
    db.collection('complaints').createIndex({ off: 1 }),
    db.collection('complaints').createIndex({ citizenId: 1 }),
    db.collection('complaintEvidence').createIndex({ complaintId: 1 }),
    db.collection('auditLogs').createIndex({ seq: -1 }, { unique: true }),
    db.collection('serverLogs').createIndex({ sequence: 1 }, { unique: true }),
    db.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('rateLimits').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('registrationApplications').createIndex({ referenceNumber: 1 }),
  ]);
  // Ensure meta.seeded exists so authenticated /api/data reads succeed cleanly on fresh setups.
  await db.collection('meta').updateOne(
    { _id: 'seeded' },
    { $setOnInsert: { at: new Date() } },
    { upsert: true },
  );
  const imported = await importLegacyAudit();
  if (imported) console.log(`Moved ${imported} old audit entries into the protected audit log.`);
} catch (error) {
  console.error('\nCould not connect to MongoDB:', error.message);
  console.error('Is MongoDB running? Check MONGODB_URI in server/.env\n');
  process.exit(1);
}

try {
  await serverLog.append({ eventType: 'server_started' });
} catch (error) {
  console.error('Could not write server startup log:', error.message);
  process.exit(1);
}

const server = app.listen(config.port, () => console.log(`CMPR API running at http://localhost:${config.port}`));
let shutdownPromise;
const shutdown = () => {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = new Promise((resolve, reject) => {
    server.close(error => (error ? reject(error) : resolve()));
  }).then(async () => {
    await serverLog.flush();
    try {
      await serverLog.append({ eventType: 'server_stopping' });
    } finally {
      await closeDb();
    }
  }).catch(error => {
    console.error('Graceful server shutdown failed:', error.message);
    process.exitCode = 1;
  });
  return shutdownPromise;
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
