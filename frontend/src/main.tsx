import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/tokens.less';
import { App } from './App';

// 当服务热更新或重启导致懒加载 Chunk 哈希变更时，自动无感刷新一次防止白屏报错
window.addEventListener('vite:preloadError', () => {
  const key = 'wtc_chunk_reload_ts';
  const lastReload = Number(window.sessionStorage.getItem(key) || 0);
  if (Date.now() - lastReload > 10_000) {
    window.sessionStorage.setItem(key, String(Date.now()));
    window.location.reload();
  }
});

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
