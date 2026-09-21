import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const API = 'http://localhost:3001';

/**
 * The client never needs to know the server's URL: in development these paths are
 * proxied to the API, and in production Caddy serves both from one origin.
 *
 * The API paths are listed explicitly rather than behind a single `/api` prefix,
 * because those are the paths PROJECT_PLAN.md section 8.6 defines. Client-side routes
 * are kept clear of them — the page that redeems a share link is `/join/:token`, not
 * `/share/:token`, so it is not swallowed by the proxy.
 */
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/auth': { target: API, changeOrigin: true },
      '/docs': { target: API, changeOrigin: true },
      '/me': { target: API, changeOrigin: true },
      '/ws-ticket': { target: API, changeOrigin: true },
      '/share': { target: API, changeOrigin: true },
      '/healthz': { target: API, changeOrigin: true },
      // Upgraded rather than proxied as plain HTTP, hence the `ws` flag.
      '/ws': { target: API.replace('http', 'ws'), ws: true },
    },
  },
});
