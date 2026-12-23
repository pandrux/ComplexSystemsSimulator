import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Relative base so the built app can be served from any path (or opened from a static host).
export default defineConfig({
  base: './',
  plugins: [react()],
});
