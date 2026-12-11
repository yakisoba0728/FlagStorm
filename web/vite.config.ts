import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:3000',
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    // 프로덕션 빌드에서는 소스맵을 게이트 (정보 노출 방지 — 보안 검토 픽스).
    // 필요 시 'hidden' + 인증된 뷰어에만 .map 서빙 전략으로 확장 가능.
    sourcemap: mode !== 'production',
  },
}));