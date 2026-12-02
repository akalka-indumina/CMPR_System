import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServerLogWriter, verifyServerLogRows } from '../src/serverLog.js';

function createCollection() {
  const records = [];
  return {
    records,
    find() {
      let direction = -1;
      let limit = Infinity;
      const cursor = {
        sort(spec) {
          direction = spec.sequence;
          return cursor;
        },
        limit(count) {
          limit = count;
          return cursor;
        },
        async next() {
          return [...records].sort((a, b) => direction * (a.sequence - b.sequence)).slice(0, limit)[0] || null;
        },
        async toArray() {
          return [...records].sort((a, b) => direction * (a.sequence - b.sequence)).slice(0, limit);
        },
      };
      return cursor;
    },
    async insertOne(record) {
      if (records.some(existing => existing.sequence === record.sequence)) {
        const error = new Error('Duplicate sequence');
        error.code = 11000;
        throw error;
      }
      records.push(record);
    },
  };
}

const collection = createCollection();
const writer = createServerLogWriter(() => collection);
await Promise.all(Array.from({ length: 5 }, (_, index) => writer.append({
  eventType: 'http_request',
  method: 'GET',
  path: `/api/test/${index}`,
  status: 200,
  durationMs: index,
  clientIp: '192.0.2.10',
  body: 'must not be saved',
})));

assert.deepEqual(collection.records.map(record => record.sequence), [1, 2, 3, 4, 5]);
assert.equal(collection.records[0].previousHash, '');
assert.equal(collection.records[1].previousHash, collection.records[0].hash);
assert.equal(collection.records[0].clientIp, '192.0.2.10');
assert.equal('body' in collection.records[0], false);
assert.deepEqual(verifyServerLogRows(collection.records), { ok: true, count: 5 });

collection.records[2].path = '/changed';
assert.deepEqual(verifyServerLogRows(collection.records), { ok: false, count: 5, brokenAt: 3 });

const legacyRecord = {
  sequence: 1,
  timestamp: '2026-01-01T00:00:00.000Z',
  eventType: 'server_started',
  method: '',
  path: '',
  status: null,
  durationMs: null,
  actorId: '',
  actorRole: '',
  errorType: '',
  previousHash: '',
};
legacyRecord.hash = createHash('sha256')
  .update(JSON.stringify([
    legacyRecord.sequence, legacyRecord.timestamp, legacyRecord.eventType, legacyRecord.method,
    legacyRecord.path, legacyRecord.status, legacyRecord.durationMs, legacyRecord.actorId,
    legacyRecord.actorRole, legacyRecord.errorType, legacyRecord.previousHash,
  ]))
  .digest('hex');
assert.deepEqual(verifyServerLogRows([legacyRecord]), { ok: true, count: 1 });

console.log('ALL SERVER LOG TESTS PASSED');
