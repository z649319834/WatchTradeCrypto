/**
 * WatchTradeCrypto - Node.js + Fastify + TypeScript 常驻服务主入口
 * 启动方式: npm run dev (热重载) 或 npm start
 */
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { PROJECT_ROOT, configManager } from './config/configManager.js';
import { registerApiRoutes } from './api/routes.js';
import { wsHub } from './api/wsHub.js';
import { collectorService } from './collector/marketCollector.js';
import { dbManager } from './storage/dbManager.js';
import { rollingCleaner } from './storage/rollingCleaner.js';
import { installProcessFaultHandlers } from './utils/faultGuard.js';

// 捕获标准输出流断开时的 EPIPE，防止父终端关闭管道导致进程异常崩溃
process.stdout?.on?.('error', (err: NodeJS.ErrnoException) => {
  if (err.code !== 'EPIPE') throw err;
});
process.stderr?.on?.('error', (err: NodeJS.ErrnoException) => {
  if (err.code !== 'EPIPE') throw err;
});

let emergencyCleanupRef: (() => Promise<void>) | null = null;
installProcessFaultHandlers(async () => {
  if (emergencyCleanupRef) {
    await emergencyCleanupRef();
  } else {
    dbManager.close();
  }
});

async function bootstrap(): Promise<void> {
  const app = Fastify({
    logger: false,
  });

  await app.register(cors, {
    origin: true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  });

  await registerApiRoutes(app);

  // 若前端已完成生产构建，支持单端口静态托管与 SPA History 路由兜底
  const frontendDist = path.join(PROJECT_ROOT, 'frontend', 'dist');
  if (fs.existsSync(frontendDist)) {
    await app.register(fastifyStatic, {
      root: frontendDist,
      prefix: '/',
      wildcard: false,
    });

    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/') || request.url.startsWith('/ws/')) {
        return reply.code(404).send({ detail: 'Not Found' });
      }
      return reply.sendFile('index.html');
    });
  }

  wsHub.attachToServer(app.server);
  collectorService.subscribeEvents((eventType, payload) => {
    wsHub.broadcast(eventType, payload);
  });

  const srvCfg = configManager.getConfig().server;
  const host = process.env.HOST || srvCfg.host || '0.0.0.0';
  const port = Number(process.env.PORT || process.env.BACKEND_PORT || srvCfg.port || 8000);

  console.log('[WatchTradeCrypto] 正在启动 7 天滚动存储清理器与多源实盘采集服务...');
  rollingCleaner.start();

  // 先绑定端口使健康检查秒通，同时并发执行实盘源探测与 7 天历史回填
  await app.listen({ host, port });
  console.log(`[WatchTradeCrypto] 🚀 Node.js API & WS 网关已监听 http://${host}:${port}`);

  await collectorService.start();
  const srcInfo = collectorService.getActiveSourceSummary();
  console.log(
    `[WatchTradeCrypto] ✅ 实盘采集与四维共振引擎就绪！主数据源: ${srcInfo.sourceLabel} | 监控币种: ${configManager.getSymbols().join(', ')}`
  );

  let shuttingDown = false;
  const cleanupResources = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await collectorService.stop();
      rollingCleaner.stop();
      wsHub.closeAll();
      await app.close();
      dbManager.close();
    } catch (err) {
      console.error('[WatchTradeCrypto] 退出清理异常:', err);
    }
  };
  emergencyCleanupRef = cleanupResources;

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    console.log(`\n[WatchTradeCrypto] 收到 ${signal}，正在优雅停止后台采集与刷盘保存...`);
    await cleanupResources();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  console.error('[WatchTradeCrypto] 服务启动失败:', err);
  process.exit(1);
});
