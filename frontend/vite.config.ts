import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  css: {
    modules: {
      localsConvention: 'dashes',
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on('error', () => {
            // 忽略后端重启或浏览器刷新取消请求时的瞬时连接异常
          });
        },
      },
      '/ws': {
        target: 'ws://127.0.0.1:8000',
        ws: true,
        configure: (proxy) => {
          proxy.on('error', () => {
            // 忽略客户端刷新关闭页签时的 EPIPE / ECONNRESET 异常
          });
          proxy.on('proxyReqWs', (proxyReq, _req, socket) => {
            socket.on('error', () => {});
            proxyReq.on('error', () => {});
          });
          proxy.on('open', (proxySocket) => {
            proxySocket.on('error', () => {});
          });
        },
      },
    },
  },
});
