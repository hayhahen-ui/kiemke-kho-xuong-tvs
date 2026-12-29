import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // Go-live security gate (lấy ý tưởng từ Devin PR #3): không đóng gói public/real-data-bundle.json vào dist/
  publicDir: false,
  server: {
    host: '127.0.0.1',
    fs: {
      deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/public/**', '**/private-data/**', '**/docs/archive/**', '*.log'],
    },
  },
});
