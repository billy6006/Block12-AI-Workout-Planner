import { defineConfig } from 'vitest/config';
import { loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';
import pkg from './package.json' with { type: 'json' };

const planSchemaEntry = decodeURIComponent(
  new URL('./supabase/functions/_shared/plan-schema/index.ts', import.meta.url).pathname
).replace(/^\/([A-Za-z]:)/, '$1');

export default defineConfig(({ mode }) => ({
  ...(mode === 'phone-beta' && {
    envPrefix: [],
    build: { outDir: 'phone-beta' },
  }),
  plugins: [
    react(),
    tailwindcss(),
    mode === 'phone-beta' && {
      name: 'block12-phone-beta',
      transformIndexHtml(html) {
        return html
          .replace(/<link\s+[^>]*https:\/\/fonts\.g(?:oogleapis|static)\.com[^>]*>/g, '')
          .replace('<title>Block12 AI Workout Planner</title>', '<title>Block12 Beta</title>');
      },
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: '_headers',
          source: [
            '/*',
            "  Content-Security-Policy: default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
            '  X-Content-Type-Options: nosniff',
            '  X-Frame-Options: DENY',
            '  Referrer-Policy: no-referrer',
            '  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()',
            '  X-Robots-Tag: noindex, nofollow',
            '/sw.js',
            '  Cache-Control: no-cache',
          ].join('\n'),
        });
      },
    },
    mode !== 'phone-beta' && {
      name: 'block12-security-headers',
      generateBundle() {
        const env = loadEnv(mode, '.', 'VITE_');
        const supabaseOrigin = (() => {
          const raw = env.VITE_SUPABASE_URL?.trim();
          if (!raw) return 'https://*.supabase.co';
          try {
            return new URL(raw).origin;
          } catch {
            return 'https://*.supabase.co';
          }
        })();
        this.emitFile({
          type: 'asset',
          fileName: '_headers',
          source: [
            '/*',
            `  Content-Security-Policy: default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; frame-src https://challenges.cloudflare.com; connect-src 'self' ${supabaseOrigin} https://challenges.cloudflare.com; form-action 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'`,
            '  X-Content-Type-Options: nosniff',
            '  X-Frame-Options: DENY',
            '  Referrer-Policy: strict-origin-when-cross-origin',
            '  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()',
            '/sw.js',
            '  Cache-Control: no-cache',
          ].join('\n'),
        });
      },
    },
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icons/icon-192.png', 'icons/icon-512.png'],
      manifest: {
        name: mode === 'phone-beta' ? 'Block12 Beta' : 'Block12 AI Workout Planner',
        short_name: mode === 'phone-beta' ? 'Block12 Beta' : 'Block12',
        description: 'Offline-first 4-week progressive resistance training planner',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        theme_color: '#10100f',
        background_color: '#10100f',
        icons: [
          {
            src: '/icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable',
          },
        ],
      },
      workbox: {
        navigateFallback: '/index.html',
        globPatterns: ['**/*.{js,css,html,png,svg,webmanifest}'],
      },
    }),
  ],
  resolve: {
    alias: {
      '@block12/plan-schema': planSchemaEntry,
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  test: {
    environment: 'jsdom',
    exclude: ['**/deno_compat.test.ts', 'supabase/functions/tests/**', 'node_modules/**'],
    setupFiles: ['src/test/setup.ts'],
    coverage: {
      provider: 'v8',
      include: [
        'supabase/functions/_shared/plan-schema/**/*.ts',
        'src/plans/**/*.ts',
        'src/services/localBackup.ts',
        'src/services/localWorkspace.ts',
        'src/services/outboxEntries.ts',
        'src/services/syncOutbox.ts',
      ],
      exclude: ['**/*.test.*'],
      thresholds: {
        branches: 85,
      },
    },
  },
}));
