import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

/** Logs every dev-server request so we can see what the Tauri webview actually fetches. */
function webviewRequestLogger(): Plugin {
  return {
    name: 'researchspace:webview-request-logger',
    apply: 'serve',
    configureServer(server) {
      const announce = () => {
        const urls = server.resolvedUrls;
        const all = [...(urls?.local ?? []), ...(urls?.network ?? [])];
        console.log(
          `[webview-req] vite listening on ${all.length > 0 ? all.join(', ') : '(no resolved urls yet)'}`,
        );
      };
      if (server.httpServer?.listening) announce();
      else server.httpServer?.once('listening', announce);
      server.middlewares.use((req, _res, next) => {
        // Vite's Connect types lose Node's IncomingMessage fields without @types/node, so narrow at runtime.
        const { method, url } = req as { method?: unknown; url?: unknown };
        const line = `${typeof method === 'string' ? method : '?'} ${
          typeof url === 'string' ? url : '/'
        }`.slice(0, 110);
        console.log(`[webview-req] ${line}`);
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), webviewRequestLogger()],
  server: {
    port: 5173,
    strictPort: true,
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
