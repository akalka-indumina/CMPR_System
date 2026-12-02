import { createHash } from 'node:crypto';

const EVENT_TYPES = new Set(['http_request', 'server_started', 'server_stopping']);
const HASH_FIELDS_V1 = [
  'sequence', 'timestamp', 'eventType', 'method', 'path', 'status', 'durationMs',
  'actorId', 'actorRole', 'errorType', 'previousHash',
];
const HASH_FIELDS_V2 = [...HASH_FIELDS_V1.slice(0, -1), 'clientIp', 'previousHash'];

const shortText = (value, max) => String(value ?? '').replace(/[\r\n]/g, ' ').slice(0, max);
const hashRecord = record => createHash('sha256')
  .update(JSON.stringify((Object.hasOwn(record, 'clientIp') ? HASH_FIELDS_V2 : HASH_FIELDS_V1)
    .map(field => record[field])))
  .digest('hex');

function createRecord(sequence, previousHash, event) {
  const eventType = EVENT_TYPES.has(event.eventType) ? event.eventType : 'http_request';
  const status = Number.isInteger(event.status) && event.status >= 100 && event.status <= 599
    ? event.status
    : null;
  const durationMs = Number.isFinite(event.durationMs) && event.durationMs >= 0
    ? Math.round(event.durationMs)
    : null;
  const record = {
    sequence,
    timestamp: new Date().toISOString(),
    eventType,
    method: shortText(event.method, 16),
    path: shortText(event.path, 512),
    status,
    durationMs,
    actorId: shortText(event.actorId, 120),
    actorRole: shortText(event.actorRole, 40),
    errorType: shortText(event.errorType, 100),
    clientIp: shortText(event.clientIp, 64),
    previousHash,
  };
  return { ...record, hash: hashRecord(record) };
}

async function insertNext(collection, event) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const previous = await collection.find({}).sort({ sequence: -1 }).limit(1).next();
    const record = createRecord((previous?.sequence || 0) + 1, previous?.hash || '', event);
    try {
      await collection.insertOne(record);
      return record;
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
  }
  throw new Error('Could not append server log after repeated sequence conflicts.');
}

export function createServerLogWriter(getCollection) {
  let queue = Promise.resolve();

  const append = event => {
    const pending = queue.then(() => insertNext(getCollection(), event));
    queue = pending.catch(() => {});
    return pending;
  };

  return { append, flush: () => queue };
}

export function verifyServerLogRows(rows) {
  let previousHash = '';
  for (const [index, record] of rows.entries()) {
    if (record.sequence !== index + 1
      || record.previousHash !== previousHash
      || record.hash !== hashRecord(record)) {
      return { ok: false, count: rows.length, brokenAt: record.sequence };
    }
    previousHash = record.hash;
  }
  return { ok: true, count: rows.length };
}

export async function verifyServerLogChain(collection) {
  const rows = await collection.find({}).sort({ sequence: 1 }).toArray();
  return verifyServerLogRows(rows);
}
