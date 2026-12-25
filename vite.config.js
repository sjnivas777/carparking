import { defineConfig } from 'vite';
import { resolve } from 'node:path';

const pages = ['index','login','create-account','forget-password','admin','customer'];
const proxy = { '/api': process.env.PARKING_API_URL || 'http://127.0.0.1:3000' };

export default defineConfig({
  server: { host: '127.0.0.1', proxy },
  preview: { host: '127.0.0.1', proxy },
  build: {
    rollupOptions: {
      input: Object.fromEntries(pages.map(page => [page, resolve(process.cwd(), page + '.html')]))
    }
  }
});
