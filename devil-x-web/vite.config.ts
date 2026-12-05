import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  resolve: {
    dedupe: ['onnxruntime-web']
  },
  plugins: [
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['devil-x-mark.svg'],
      manifest: {
        name: 'Devil-X AI',
        short_name: 'Devil-X',
        description: 'Devil-X — Private, offline-ready AI created by MD.Shamim (Devil-X).',
        theme_color: '#0d0d10',
        background_color: '#0d0d10',
        display: 'standalone',
        start_url: '/',
        icons: [
          {
            src: '/devil-x-mark.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any maskable'
          }
        ]
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,webmanifest}'],
        globIgnores: [
          '**/text-worker-*.js',
          '**/media-worker-*.js',
          '**/audio-model-*.js',
          '**/transformers.web-*.js',
          '**/pdf-*.js',
          '**/pdf.worker-*.js',
          '**/mammoth.browser-*.js',
          '**/*.wasm'
        ],
        navigateFallback: '/index.html',
        runtimeCaching: [
          {
            urlPattern: /^https:\/\/huggingface\.co\//,
            handler: 'NetworkOnly'
          }
        ]
      }
    })
  ],
  worker: {
    format: 'es'
  },
  build: {
    target: 'es2022'
  }
});
