import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));

// Admin SPA root is admin-web/, output admin-web/dist (served by the noospire-admin Worker).
export default defineConfig({
  root,
  publicDir: 'public',
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false, target: 'es2022' },
  server: {
    port: 5174,
    proxy: { '/api': { target: 'http://127.0.0.1:8797', changeOrigin: false } },
  },
});
