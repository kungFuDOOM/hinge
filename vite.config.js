import { defineConfig } from 'vite';

// The production build is served from GitHub Pages at /hinge/; `vite preview` serves that same
// build at http://localhost:5210/hinge/. The dev server stays at /.
export default defineConfig(({ command, isPreview }) => ({
  base: command === 'build' || isPreview ? '/hinge/' : '/',
  server: { host: '0.0.0.0', port: 5210 },
  build: { chunkSizeWarningLimit: 900 },
}));
