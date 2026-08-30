import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  server: {
    port: 5173,
    open: true,
    proxy: {
      // ローカル VLM（Ollama）へのプロキシ。
      // ブラウザから直接 11434 を叩くと CORS で弾かれるため開発サーバ側で中継する。
      // Ollama が起動していなくてもアプリはルールベース判断で完全に動作する。
      '/ollama': {
        target: process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/ollama/, ''),
      },
    },
  },
  build: {
    outDir: 'dist',
    target: 'es2022',
    chunkSizeWarningLimit: 1200,
  },
  worker: {
    format: 'es',
  },
});
