/**
 * 后端进程级异常分级隔离、崩溃日志落盘与紧急刷盘自愈模块 (FaultGuard)
 * 设计原则：
 * 1. 瞬态网络/套接字异常 (EPIPE / ECONNRESET / ETIMEDOUT / UND_ERR_* / WebSocket 握手中断) 原地吸收隔离，绝不中断实时流；
 * 2. 致命不可恢复异常 (内存/状态损坏等) 立即触发紧急同步刷盘与 SQLite 安全关闭，并以退出码 75 交由外层 Supervisor 在 1s 内干净重启；
 * 3. 异常日志自动按 5MB 滚动切片写入 logs/crash-events.log，杜绝磁盘无限膨胀。
 */
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from '../config/configManager.js';

const CRASH_LOG_PATH = path.join(PROJECT_ROOT, 'logs', 'crash-events.log');
const MAX_CRASH_LOG_BYTES = 5 * 1024 * 1024;

const TRANSIENT_ERROR_CODES = new Set([
  'EPIPE',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNABORTED',
  'ABORT_ERR',
  'ERR_STREAM_WRITE_AFTER_END',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_ABORTED',
]);

const TRANSIENT_MESSAGE_PATTERNS = [
  'fetch failed',
  'socket hang up',
  'read econnreset',
  'write epipe',
  'websocket was closed before the connection was established',
  'unexpected server response',
  'network timeout',
  'premature close',
];

let absorbedFaultCount = 0;
let fatalHandlingInProgress = false;

function formatUtc8Timestamp(): string {
  const d = new Date(Date.now() + 8 * 3600_000);
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

export function extractErrorDetails(err: unknown): {
  name: string;
  code: string;
  message: string;
  stack: string;
} {
  if (err && typeof err === 'object') {
    const obj = err as Record<string, unknown>;
    const cause =
      obj.cause && typeof obj.cause === 'object'
        ? (obj.cause as Record<string, unknown>)
        : undefined;
    const code = String(obj.code || cause?.code || '');
    const name = String(obj.name || 'Error');
    const message = String(obj.message || cause?.message || err);
    const stack = String(obj.stack || message);
    return { name, code, message, stack };
  }
  const text = String(err);
  return { name: 'UnknownError', code: '', message: text, stack: text };
}

/**
 * 判断异常是否属于可原地吸收的瞬态网络 / 流 I/O 异常
 */
export function isTransientRecoverableError(err: unknown): boolean {
  const { name, code, message } = extractErrorDetails(err);
  const upperCode = code.toUpperCase();

  if (
    upperCode &&
    (TRANSIENT_ERROR_CODES.has(upperCode) ||
      upperCode.startsWith('WS_ERR_') ||
      upperCode.startsWith('UND_ERR_'))
  ) {
    return true;
  }

  // 语法/引用/数据库损坏等致命编程或状态错误不可原地忽略，需安全刷盘后由守护器干净重启
  if (
    name === 'ReferenceError' ||
    name === 'SyntaxError' ||
    upperCode === 'EADDRINUSE' ||
    upperCode.startsWith('SQLITE_CORRUPT')
  ) {
    return false;
  }

  const lowerMsg = message.toLowerCase();
  return TRANSIENT_MESSAGE_PATTERNS.some((pat) => lowerMsg.includes(pat));
}

export function recordFaultLog(kind: string, recovered: boolean, err: unknown): void {
  try {
    fs.mkdirSync(path.dirname(CRASH_LOG_PATH), { recursive: true });
    if (fs.existsSync(CRASH_LOG_PATH)) {
      const stat = fs.statSync(CRASH_LOG_PATH);
      if (stat.size >= MAX_CRASH_LOG_BYTES) {
        fs.renameSync(CRASH_LOG_PATH, `${CRASH_LOG_PATH}.1`);
      }
    }
    const info = extractErrorDetails(err);
    const tag = recovered ? 'ABSORBED_RECOVERED' : 'FATAL_TRIGGER_RESTART';
    const entry = `[${formatUtc8Timestamp()} UTC+8] [${kind}] [${tag}] code=${info.code || 'N/A'} ${info.stack}\n`;
    fs.appendFileSync(CRASH_LOG_PATH, entry, 'utf-8');
  } catch {
    // ignore disk log errors
  }
}

export interface FaultRuntimeStats {
  supervised: boolean;
  uptime_seconds: number;
  restart_count: number;
  last_restart_reason: string;
  absorbed_faults: number;
}

export function getFaultRuntimeStats(): FaultRuntimeStats {
  return {
    supervised: process.env.WTC_SUPERVISED === '1',
    uptime_seconds: Math.floor(process.uptime()),
    restart_count: Number(process.env.WTC_RESTART_COUNT || 0),
    last_restart_reason: String(process.env.WTC_LAST_RESTART_REASON || ''),
    absorbed_faults: absorbedFaultCount,
  };
}

/**
 * 挂载全局进程未捕获异常与未处理 Promise 拒绝防线
 */
export function installProcessFaultHandlers(
  onFatalEmergencyFlush: (reason: string) => Promise<void> | void
): void {
  process.on('unhandledRejection', (reason) => {
    const recoverable = isTransientRecoverableError(reason);
    absorbedFaultCount += 1;
    recordFaultLog('unhandledRejection', true, reason);
    const info = extractErrorDetails(reason);
    console.warn(
      `[FaultGuard] 🛡️ 拦截未处理异步 Promise 异常 (${recoverable ? '瞬态网络波动' : '业务异步异常'}): ${info.message}`
    );
  });

  process.on('uncaughtException', (err) => {
    if (isTransientRecoverableError(err)) {
      absorbedFaultCount += 1;
      recordFaultLog('uncaughtException', true, err);
      const info = extractErrorDetails(err);
      console.warn(
        `[FaultGuard] 🛡️ 已原地吸收底层瞬态 I/O 异常 (${info.code || info.name}): ${info.message}`
      );
      return;
    }

    if (fatalHandlingInProgress) return;
    fatalHandlingInProgress = true;

    recordFaultLog('uncaughtException', false, err);
    console.error(
      '[FaultGuard] 🚨 捕获致命未预期异常，正在紧急刷盘保存数据并触发守护器秒级自动重启:',
      err
    );

    const forceExitTimer = setTimeout(() => {
      process.exit(75);
    }, 2500);
    forceExitTimer.unref();

    Promise.resolve()
      .then(() => onFatalEmergencyFlush('uncaughtException'))
      .catch(() => {})
      .finally(() => {
        process.exit(75);
      });
  });
}
