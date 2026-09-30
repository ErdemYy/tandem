import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const API = 'http://localhost:3001';

/**
 * The client never needs to know the server's URL: in development these paths are
 * proxied to the API, and in production Caddy serves both from one origin.
 *
 * The API paths are listed explicitly rather than behind a single `/api` prefix so
 * that client-side routes never collide with a proxy prefix. The share-link
 * redemption page is `/join/:token` on the client and `/share/:token/accept` on the
 * server, kept distinct so the client route is never swallowed by the proxy.
 */
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/auth': { target: API, changeOrigin: true },
      '/me': { target: API, changeOrigin: true },
      '/workspaces': { target: API, changeOrigin: true },
      '/ws-ticket': { target: API, changeOrigin: true },
      '/share': { target: API, changeOrigin: true },
      '/healthz': { target: API, changeOrigin: true },
      '/agent': { target: API, changeOrigin: true },
      // Upgraded rather than proxied as plain HTTP, hence the `ws` flag.
      '/ws': { target: API.replace('http', 'ws'), ws: true },
    },
  },
});
