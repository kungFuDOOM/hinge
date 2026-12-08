import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  server: { host: '0.0.0.0', port: 5210 },
  build: { chunkSizeWarningLimit: 900 },
});
