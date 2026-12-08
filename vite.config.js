import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('./demo/', import.meta.url)),
  resolve: {
    alias: { 'vfx-threejs': fileURLToPath(new URL('./src/index.js', import.meta.url)) },
  },
});
