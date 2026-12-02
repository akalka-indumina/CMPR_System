import { config } from './config.js';
import { closeDb, connectDb, getDb } from './db.js';
import { verifyServerLogChain } from './serverLog.js';

try {
  await connectDb(config.mongodbUri, config.mongodbDb);
  const result = await verifyServerLogChain(getDb().collection('serverLogs'));
  if (result.ok) {
    console.log(`Server log chain is intact (${result.count} entries).`);
  } else {
    console.error(`Server log chain is broken at sequence ${result.brokenAt} (${result.count} entries).`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error('Could not verify server log:', error.message);
  process.exitCode = 1;
} finally {
  await closeDb();
}
