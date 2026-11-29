#!/usr/bin/env node
/**
 * WatchTradeCrypto 全栈进程守护与异常崩溃自愈监管器 (Zero-Dependency Supervisor)
 * 核心能力：
 * 1. 同时监管 Node.js 采集后端 (:8000) 与 React Vite 前端 (:5173)，支持前台模式与后台守护模式；
 * 2. 异常崩溃秒级自启：子进程非预期退出时按指数退避 (1s -> 2s -> 4s -> 8s -> 15s) 自动拉起，稳定运行 30s 后自动清零退避计数；
 * 3. 防重启风暴保护：若短时间内连续闪退 >=10 次，自动降频至 30s 重试并告警，杜绝 CPU 空转；
 * 4. HTTP 假死看门狗 (Watchdog)：每 15s 探测后端 /api/system/status，连续 3 次超时无响应自动强制重启自愈；
 * 5. 优雅停机联动：收到 SIGINT / SIGTERM (--stop 或 Ctrl+C) 时立即锁定停机态，安全刷盘关闭所有子进程。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_DIR = path.resolve(__dirname, '..');
const LOG_DIR = path.join(PROJECT_DIR, 'logs');

fs.mkdirSync(LOG_DIR, { recursive: true });

const args = process.argv.slice(2);
const isDaemon = args.includes('--mode=daemon');
const autoOpen = args.includes('--open');

const BACKEND_PORT = Number(process.env.BACKEND_PORT || 8000);
const FRONTEND_PORT = Number(process.env.FRONTEND_PORT || 5173);

const SUPERVISOR_PID_FILE = path.join(LOG_DIR, 'supervisor.pid');
const BACKEND_PID_FILE = path.join(LOG_DIR, 'backend.pid');
const FRONTEND_PID_FILE = path.join(LOG_DIR, 'frontend.pid');
const STATE_FILE = path.join(LOG_DIR, 'supervisor-state.json');
const SUPERVISOR_LOG_FILE = path.join(LOG_DIR, 'supervisor.log');

// 屏蔽管道断开导致的守护器自身 EPIPE
process.stdout?.on?.('error', (err) => {
  if (err?.code !== 'EPIPE') throw err;
});
process.stderr?.on?.('error', (err) => {
  if (err?.code !== 'EPIPE') throw err;
});

function formatUtc8Now() {
  const d = new Date(Date.now() + 8 * 3600_000);
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

function logSupervisor(level, msg) {
  const line = `[${formatUtc8Now()} UTC+8] [Supervisor:${level}] ${msg}`;
  try {
    fs.appendFileSync(SUPERVISOR_LOG_FILE, `${line}\n`, 'utf-8');
  } catch {
    // ignore disk log errors
  }
  if (!isDaemon) {
    const color =
      level === 'WARN' ? '\x1b[1;33m' : level === 'ERROR' ? '\x1b[1;31m' : '\x1b[1;36m';
    process.stdout.write(`${color}[WatchTradeCrypto 守护]\x1b[0m ${msg}\n`);
  }
}

let shuttingDown = false;
const supervisorStartedAt = Date.now();

/**
 * @typedef {Object} ManagedService
 * @property {string} key
 * @property {string} label
 * @property {string} cwd
 * @property {string} cmd
 * @property {string[]} cmdArgs
 * @property {string} pidFile
 * @property {string} logFile
 * @property {import('node:child_process').ChildProcess | null} child
 * @property {number} totalRestarts
 * @property {number} consecutiveRapidCrashes
 * @property {number} lastSpawnMs
 * @property {number | null} lastRestartMs
 * @property {string} lastExitReason
 * @property {string} status
 * @property {NodeJS.Timeout | null} restartTimer
 * @property {number} missedHeartbeats
 */

/** @type {Record<'backend' | 'frontend', ManagedService>} */
const services = {
  backend: {
    key: 'backend',
    label: `Node.js 实盘采集后端 (:${BACKEND_PORT})`,
    cwd: path.join(PROJECT_DIR, 'backend'),
    cmd: process.execPath,
    cmdArgs: ['--import', 'tsx', 'src/index.ts'],
    pidFile: BACKEND_PID_FILE,
    logFile: path.join(LOG_DIR, 'backend.log'),
    child: null,
    totalRestarts: 0,
    consecutiveRapidCrashes: 0,
    lastSpawnMs: 0,
    lastRestartMs: null,
    lastExitReason: '',
    status: 'STARTING',
    restartTimer: null,
    missedHeartbeats: 0,
  },
  frontend: {
    key: 'frontend',
    label: `React Vite 看盘前端 (:${FRONTEND_PORT})`,
    cwd: path.join(PROJECT_DIR, 'frontend'),
    cmd: process.execPath,
    cmdArgs: [
      './node_modules/vite/bin/vite.js',
      '--host',
      '0.0.0.0',
      '--port',
      String(FRONTEND_PORT),
    ],
    pidFile: FRONTEND_PID_FILE,
    logFile: path.join(LOG_DIR, 'frontend.log'),
    child: null,
    totalRestarts: 0,
    consecutiveRapidCrashes: 0,
    lastSpawnMs: 0,
    lastRestartMs: null,
    lastExitReason: '',
    status: 'STARTING',
    restartTimer: null,
    missedHeartbeats: 0,
  },
};

function persistState() {
  const payload = {
    supervisor_pid: process.pid,
    mode: isDaemon ? 'DAEMON' : 'FOREGROUND',
    started_at: supervisorStartedAt,
    updated_at: Date.now(),
    backend: {
      pid: services.backend.child?.pid ?? null,
      status: services.backend.status,
      restarts: services.backend.totalRestarts,
      last_spawn_at: services.backend.lastSpawnMs || null,
      last_restart_at: services.backend.lastRestartMs,
      last_exit_reason: services.backend.lastExitReason,
    },
    frontend: {
      pid: services.frontend.child?.pid ?? null,
      status: services.frontend.status,
      restarts: services.frontend.totalRestarts,
      last_spawn_at: services.frontend.lastSpawnMs || null,
      last_restart_at: services.frontend.lastRestartMs,
      last_exit_reason: services.frontend.lastExitReason,
    },
  };
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(payload, null, 2), 'utf-8');
  } catch {
    // ignore
  }
}

function calcBackoffMs(rapidCount) {
  if (rapidCount >= 10) return 30_000;
  if (rapidCount >= 5) return 15_000;
  return Math.min(15_000, 1000 * Math.pow(2, Math.max(0, rapidCount - 1)));
}

/**
 * 启动并监管单个子服务
 * @param {ManagedService} svc
 */
function startService(svc) {
  if (shuttingDown) return;
  if (svc.restartTimer) {
    clearTimeout(svc.restartTimer);
    svc.restartTimer = null;
  }

  const logStream = fs.createWriteStream(svc.logFile, { flags: 'a' });
  logStream.on('error', () => {});

  const childEnv = {
    ...process.env,
    BACKEND_PORT: String(BACKEND_PORT),
    FRONTEND_PORT: String(FRONTEND_PORT),
    WTC_SUPERVISED: '1',
    WTC_RESTART_COUNT: String(svc.totalRestarts),
    WTC_LAST_RESTART_REASON: svc.lastExitReason,
  };

  svc.lastSpawnMs = Date.now();
  svc.missedHeartbeats = 0;
  svc.status = 'RUNNING';

  const child = spawn(svc.cmd, svc.cmdArgs, {
    cwd: svc.cwd,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  svc.child = child;
  if (child.pid) {
    try {
      fs.writeFileSync(svc.pidFile, String(child.pid), 'utf-8');
    } catch {
      // ignore
    }
  }
  persistState();

  logSupervisor(
    'INFO',
    `${svc.label} 已拉起 (PID: ${child.pid ?? 'unknown'}, 累计自愈重启: ${svc.totalRestarts} 次)`
  );

  child.stdout?.on('data', (chunk) => {
    logStream.write(chunk);
    if (!isDaemon) {
      process.stdout.write(chunk);
    }
  });

  child.stderr?.on('data', (chunk) => {
    logStream.write(chunk);
    if (!isDaemon) {
      process.stderr.write(chunk);
    }
  });

  child.on('error', (err) => {
    logSupervisor('ERROR', `${svc.label} 进程启动异常: ${err.message}`);
  });

  child.on('exit', (code, signal) => {
    logStream.end();
    if (svc.child === child) {
      svc.child = null;
    }
    try {
      if (fs.existsSync(svc.pidFile)) {
        fs.unlinkSync(svc.pidFile);
      }
    } catch {
      // ignore
    }

    if (shuttingDown) {
      svc.status = 'STOPPED';
      persistState();
      return;
    }

    const uptimeMs = Date.now() - svc.lastSpawnMs;
    if (uptimeMs >= 30_000) {
      // 稳定运行满 30 秒后清零连续闪退计数，下次异常可立即 1s 快速恢复
      svc.consecutiveRapidCrashes = 1;
    } else {
      svc.consecutiveRapidCrashes += 1;
    }

    svc.totalRestarts += 1;
    svc.lastRestartMs = Date.now();
    svc.lastExitReason = signal ? `signal:${signal}` : `code:${code ?? 'unknown'}`;
    svc.status = 'RESTARTING';
    persistState();

    const delayMs = calcBackoffMs(svc.consecutiveRapidCrashes);
    const stormNote =
      svc.consecutiveRapidCrashes >= 10
        ? '（触发防风暴限频保护，请检查端口占用或配置）'
        : '';

    logSupervisor(
      'WARN',
      `⚡ 检测到 ${svc.label} 异常退出 (${svc.lastExitReason}, 存活 ${(uptimeMs / 1000).toFixed(1)}s)，将在 ${(delayMs / 1000).toFixed(1)}s 后自动重启恢复 [第 ${svc.totalRestarts} 次]${stormNote}`
    );

    svc.restartTimer = setTimeout(() => {
      startService(svc);
    }, delayMs);
  });
}

/**
 * HTTP 健康看门狗：检测后端事件循环假死 / 无响应并自动强制重启
 */
function probeBackendHealth() {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port: BACKEND_PORT,
        path: '/api/system/status',
        timeout: 5000,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => {
      resolve(false);
    });
  });
}

const watchdogInterval = setInterval(async () => {
  if (shuttingDown) return;
  const bSvc = services.backend;
  if (!bSvc.child || bSvc.status !== 'RUNNING') return;

  // 刚启动前 25 秒给予回填与建连宽限期
  if (Date.now() - bSvc.lastSpawnMs < 25_000) return;

  const healthy = await probeBackendHealth();
  if (healthy) {
    bSvc.missedHeartbeats = 0;
    return;
  }

  bSvc.missedHeartbeats += 1;
  logSupervisor(
    'WARN',
    `后端健康探针超时未响应 (${bSvc.missedHeartbeats}/3)`
  );

  if (bSvc.missedHeartbeats >= 3 && bSvc.child) {
    bSvc.missedHeartbeats = 0;
    const hungChild = bSvc.child;
    logSupervisor(
      'ERROR',
      `🚨 后端连续 3 次健康探针超时假死 (PID: ${hungChild.pid})，执行强制终止并自动拉起新实例...`
    );
    try {
      hungChild.kill('SIGTERM');
    } catch {
      // ignore
    }
    setTimeout(() => {
      if (hungChild.exitCode === null && hungChild.signalCode === null) {
        try {
          hungChild.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, 3500).unref();
  }
}, 15_000);
watchdogInterval.unref();

/**
 * 优雅关闭所有受管子服务并退出守护器
 */
function gracefulShutdown(sigName) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(watchdogInterval);

  logSupervisor('INFO', `收到 ${sigName}，正在安全关闭前端与后端服务（已锁定停止自动重启）...`);

  for (const svc of Object.values(services)) {
    if (svc.restartTimer) {
      clearTimeout(svc.restartTimer);
      svc.restartTimer = null;
    }
    if (svc.child) {
      try {
        svc.child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  }

  const forceTimer = setTimeout(() => {
    for (const svc of Object.values(services)) {
      if (svc.child && svc.child.exitCode === null) {
        try {
          svc.child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
    cleanupSupervisorFiles();
    process.exit(0);
  }, 5000);
  forceTimer.unref();

  const checkDone = setInterval(() => {
    const anyAlive = Object.values(services).some(
      (s) => s.child !== null && s.child.exitCode === null && s.child.signalCode === null
    );
    if (!anyAlive) {
      clearInterval(checkDone);
      cleanupSupervisorFiles();
      logSupervisor('INFO', '全部服务已安全退出。');
      process.exit(0);
    }
  }, 120);
}

function cleanupSupervisorFiles() {
  for (const f of [SUPERVISOR_PID_FILE, BACKEND_PID_FILE, FRONTEND_PID_FILE]) {
    try {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    } catch {
      // ignore
    }
  }
  persistState();
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  logSupervisor('ERROR', `守护器捕获内部异常 (已隔离不退出): ${err?.stack || err}`);
});
process.on('unhandledRejection', (reason) => {
  logSupervisor('ERROR', `守护器捕获未处理 Promise 拒绝 (已隔离不退出): ${String(reason)}`);
});

// 写入守护进程 PID 并顺序启动后端与前端
fs.writeFileSync(SUPERVISOR_PID_FILE, String(process.pid), 'utf-8');
logSupervisor(
  'INFO',
  `守护监管器已启动 (PID: ${process.pid}, 模式: ${isDaemon ? '后台常驻 DAEMON' : '前台交互 FOREGROUND'})`
);

startService(services.backend);
startService(services.frontend);

if (!isDaemon && autoOpen && process.platform === 'darwin') {
  setTimeout(() => {
    spawn('open', [`http://localhost:${FRONTEND_PORT}`], {
      stdio: 'ignore',
      detached: true,
    }).unref();
  }, 1800).unref();
}
