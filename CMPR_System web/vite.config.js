import { readFileSync } from 'node:fs';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

const toPort = (value, fallback) => {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const apiTarget = env.VITE_API_TARGET || 'http://127.0.0.1:5000';
  const citizenPort = toPort(env.VITE_CITIZEN_PORT, 5173);
  const staffPort = toPort(env.VITE_STAFF_PORT, 5174);
  const api = { '/api': { target: apiTarget, changeOrigin: true } };

  return {
    plugins: [react()],
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version || '1.0.0'),
    },
    server: {
      port: mode === 'staff' ? staffPort : citizenPort,
      strictPort: true,
      proxy: api,
    },
    preview: { proxy: api },
  };
});
