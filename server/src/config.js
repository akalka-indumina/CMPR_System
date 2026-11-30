// config.js - single source of truth for server configuration (loaded from server/.env).
import 'dotenv/config';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const toInt = (value, fallback) => {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const parseOrigins = value => String(value || '')
  .split(',')
  .map(item => item.trim())
  .filter(Boolean);

export const config = {
  port: toInt(process.env.PORT, 5000),
  mongodbUri: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017',
  mongodbDb: process.env.MONGODB_DB || 'cmpr',
  hashIterations: toInt(process.env.HASH_ITERATIONS, 120000),
  sessionHours: toInt(process.env.SESSION_HOURS, 12),
  corsOrigins: parseOrigins(
    process.env.CORS_ORIGINS
      || 'http://localhost:5173,http://localhost:5174,http://127.0.0.1:5173,http://127.0.0.1:5174',
  ),
  rateLimitWindowMs: toInt(process.env.RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000),
  rateLimitMaxFailures: toInt(process.env.RATE_LIMIT_MAX_FAILURES, 10),
  appVersion: pkg.version || '1.0.0',
  nodeEnv: process.env.NODE_ENV || 'development',
};
