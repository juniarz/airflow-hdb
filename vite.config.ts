import { defineConfig } from 'vite';
import basicSsl from '@vitejs/plugin-basic-ssl';

// `npm run dev:lan` (mode "lan") serves over HTTPS with a self-signed certificate, because
// browsers only expose WebGPU on https or localhost. Every other mode stays plain HTTP.
export default defineConfig(({ mode }) => ({
  build: { target: 'es2022' },
  plugins: mode === 'lan' ? [basicSsl()] : [],
}));
