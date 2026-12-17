import { defineConfig } from 'vite';
import solid from 'vite-plugin-solid';

export default defineConfig({
  plugins: [solid()],
  envDir: false,
  publicDir: false,
  build: { modulePreload: false },
});
