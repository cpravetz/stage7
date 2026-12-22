import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const hauxOrigin = env.HAUX_ORIGIN || 'http://localhost:5173';

  return {
  plugins: [react()],
  define: {
    'import.meta.env.HAUX_ORIGIN': JSON.stringify(hauxOrigin),
  },
  test: {
    environment: 'happy-dom',
    globals: true,
  },
  server: {
    port: 8080,
    proxy: {
      '/api/agent-runtime': {
        target: 'http://localhost:3400',
        changeOrigin: true,
      },
      '/api/temporal': {
        target: 'http://localhost:4100',
        changeOrigin: true,
      },
      '/api/auth': {
        target: 'http://localhost:4300',
        changeOrigin: true,
      },
      '/api/brain': {
        target: 'http://localhost:3100',
        changeOrigin: true,
      },
      '/api/workers': {
        // Through the gateway, as in production (nginx.conf routes every
        // /api path there): the gateway verifies the bearer token and stamps
        // x-stage7-user-id — worker-pool scopes skill-run storage to it, and
        // without it a save executes ownerless where user-scoped picker reads
        // never look.
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      '/api/vault': {
        target: 'http://localhost:4000',
        changeOrigin: true,
      },
      '/api/persistence': {
        target: 'http://localhost:4200',
        changeOrigin: true,
      },
      '/api/artifacts': {
        target: 'http://localhost:4200',
        changeOrigin: true,
      },
      '/api/tool-executor': {
        // Through the gateway, as in production (nginx.conf): the gateway
        // verifies the bearer token and stamps x-stage7-user-id — the owner
        // identity that user-scoped stores and reference-data reads require.
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
  };
});
