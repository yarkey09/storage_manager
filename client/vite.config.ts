import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const calculate = process.env.CALCULATE_DEV_URL || 'http://127.0.0.1:4190';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 4192,
    strictPort: false,
    proxy: {
      '/api': calculate,
      '/health': calculate,
    },
  },
});
