/// <reference types="vitest/config" />
import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// The app's version is the one release-please bumps in tauri.conf.json (it is also what About shows).
const appVersion = (JSON.parse(readFileSync(new URL('./src-tauri/tauri.conf.json', import.meta.url), 'utf8')) as { version: string }).version;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  define: { __APP_VERSION__: JSON.stringify(appVersion) },
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: { port: 1420, strictPort: true, fs: { allow: ['.', '../../packages/hub-client', '../../CHANGELOG.md'] }, watch: { ignored: ['**/src-tauri/**'] } },
  test: { exclude: ['e2e/**', 'node_modules/**', 'src-tauri/**'], environment: 'jsdom', globals: true, setupFiles: './src/test-setup.ts' },
});
