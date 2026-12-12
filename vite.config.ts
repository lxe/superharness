import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';

/**
 * Content Security Policy for the built renderer (Electron's file:// window and web mode).
 * Not applied to `vite dev`, whose HMR needs inline scripts and a websocket. Styles stay
 * 'unsafe-inline' for React style props; transcript HTML has no style attributes after sanitizing.
 */
export const RENDERER_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: sh-media: https: http:",
  "media-src 'self' data: blob: sh-media: https: http:",
  "font-src 'self' data:",
  "connect-src 'self' sh-media:",
  // Agent HTML embeds: sandboxed iframes on sh-media:// (desktop) or media?… (web mode).
  "frame-src 'self' sh-media:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const productionCsp = (): Plugin => ({
  name: 'superharness-csp',
  apply: 'build',
  transformIndexHtml: (html) =>
    html.replace(
      /<head>/i,
      `<head>\n    <meta http-equiv="Content-Security-Policy" content="${RENDERER_CSP}" />`
    ),
});

export default defineConfig({
  plugins: [react(), tailwindcss(), productionCsp()],
  root: path.resolve(__dirname, 'src/renderer'),
  base: './',
  build: {
    outDir: path.resolve(__dirname, 'dist/renderer'),
    emptyOutDir: true,
  },
  server: {
    port: 5179,
    strictPort: true,
  },
});
