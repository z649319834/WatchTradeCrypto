/**
 * SQLite WAL 高性能存储管理器 (better-sqlite3)
 * 特性：
 * 1. 常驻单例连接 + Write-Ahead Logging (WAL) 高并发模式；
 * 2. 自动检测并一次性清空旧版 Python SANDBOX_FALLBACK 污染的假行情数据；
 * 3. 支持 7 天周期滚动淘汰与增量空间回收 (incremental_vacuum)。
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { configManager } from '../config/configManager.js';
import type { StorageHealthInfo } from '../types/domain.js';

const CURRENT_SCHEMA_EDITION = '2.0-nodejs-live';
const CURRENT_SIGNAL_MODEL_VERSION = '4.0-mtf-squeeze-pullback';

export class DatabaseManager {
  public readonly dbPath: string;
  public readonly db: Database.Database;
  public lastCleanTimeMs: number;

  constructor(customDbPath?: string) {
    this.dbPath = customDbPath || configManager.getDbPath();
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new Database(this.dbPath, { timeout: 10000 });
    this.lastCleanTimeMs = Date.now();
    this.configurePragmas();
    this.initSchemaAndSanitizeLegacy();
  }

  private configurePragmas(): void {
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('temp_store = MEMORY');
    this.db.pragma('cache_size = -16000'); // 约 16MB 页缓存
    this.db.pragma('auto_vacuum = INCREMENTAL');
  }

  private initSchemaAndSanitizeLegacy(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS system_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS price_buckets_hourly (
        symbol TEXT NOT NULL,
        hour_ts INTEGER NOT NULL,
        price_bin REAL NOT NULL,
        bin_size REAL NOT NULL,
        long_open_usd REAL NOT NULL DEFAULT 0,
        short_open_usd REAL NOT NULL DEFAULT 0,
        long_close_usd REAL NOT NULL DEFAULT 0,
        short_close_usd REAL NOT NULL DEFAULT 0,
        spot_buy_usd REAL NOT NULL DEFAULT 0,
        spot_sell_usd REAL NOT NULL DEFAULT 0,
        liq_long_usd REAL NOT NULL DEFAULT 0,
        liq_short_usd REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (symbol, hour_ts, price_bin)
      );
      CREATE INDEX IF NOT EXISTS idx_buckets_symbol_ts
        ON price_buckets_hourly (symbol, hour_ts);

      CREATE TABLE IF NOT EXISTS klines (
        symbol TEXT NOT NULL,
        market_type TEXT NOT NULL,
        interval TEXT NOT NULL,
        open_time INTEGER NOT NULL,
        close_time INTEGER NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume REAL NOT NULL,
        quote_volume REAL NOT NULL,
        taker_buy_quote REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (symbol, market_type, interval, open_time)
      );
      CREATE INDEX IF NOT EXISTS idx_klines_query
        ON klines (symbol, market_type, interval, open_time DESC);

      CREATE TABLE IF NOT EXISTS significant_trades (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        market_type TEXT NOT NULL,
        side TEXT NOT NULL,
        action_type TEXT NOT NULL,
        price REAL NOT NULL,
        quantity REAL NOT NULL,
        quote_volume REAL NOT NULL,
        trade_count INTEGER NOT NULL DEFAULT 1,
        slippage_ticks INTEGER NOT NULL DEFAULT 0,
        is_whale_trade INTEGER NOT NULL DEFAULT 0,
        is_liquidation INTEGER NOT NULL DEFAULT 0,
        timestamp INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sig_trades_sym_ts
        ON significant_trades (symbol, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_sig_trades_ts
        ON significant_trades (timestamp DESC);

      CREATE TABLE IF NOT EXISTS oi_snapshots (
        symbol TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        open_interest REAL NOT NULL,
        open_interest_usd REAL NOT NULL,
        funding_rate REAL NOT NULL DEFAULT 0,
        long_short_ratio REAL NOT NULL DEFAULT 1.0,
        PRIMARY KEY (symbol, timestamp)
      );
      CREATE INDEX IF NOT EXISTS idx_oi_sym_ts
        ON oi_snapshots (symbol, timestamp DESC);

      CREATE TABLE IF NOT EXISTS whale_positions (
        address TEXT NOT NULL,
        symbol TEXT NOT NULL,
        label TEXT NOT NULL,
        win_rate REAL NOT NULL DEFAULT 0.7,
        side TEXT NOT NULL,
        leverage REAL NOT NULL DEFAULT 1.0,
        position_size REAL NOT NULL,
        position_usd REAL NOT NULL,
        entry_price REAL NOT NULL,
        liquidation_price REAL,
        unrealized_pnl REAL NOT NULL DEFAULT 0,
        latest_action TEXT NOT NULL DEFAULT 'HOLD',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (address, symbol)
      );

      CREATE TABLE IF NOT EXISTS whale_deltas (
        id TEXT PRIMARY KEY,
        address TEXT NOT NULL,
        label TEXT NOT NULL,
        symbol TEXT NOT NULL,
        action TEXT NOT NULL,
        side TEXT NOT NULL,
        prev_usd REAL NOT NULL,
        curr_usd REAL NOT NULL,
        delta_usd REAL NOT NULL,
        entry_price REAL NOT NULL,
        mark_price REAL NOT NULL,
        timestamp INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_whale_deltas_ts
        ON whale_deltas (timestamp DESC);

      CREATE TABLE IF NOT EXISTS trading_signals (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        horizon TEXT NOT NULL,
        grade TEXT NOT NULL,
        direction TEXT NOT NULL,
        total_score INTEGER NOT NULL,
        trigger_price REAL NOT NULL,
        entry_low REAL NOT NULL,
        entry_high REAL NOT NULL,
        stop_loss REAL NOT NULL,
        take_profit_1 REAL NOT NULL,
        take_profit_2 REAL NOT NULL,
        risk_reward REAL NOT NULL,
        summary TEXT NOT NULL,
        breakdown_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_signals_sym_ts
        ON trading_signals (symbol, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_signals_ts
        ON trading_signals (created_at DESC);
    `);

    const editionRow = this.db
      .prepare('SELECT value FROM system_meta WHERE key = ?')
      .get('schema_edition') as { value: string } | undefined;

    if (!editionRow || editionRow.value !== CURRENT_SCHEMA_EDITION) {
      console.log(
        '[DatabaseManager] 检测到旧版数据库或首次升级至 2.0 实盘引擎，正在清理历史污染数据以重建 100% 真实盘面...'
      );
      const wipeTx = this.db.transaction(() => {
        this.db.exec(`
          DELETE FROM price_buckets_hourly;
          DELETE FROM klines;
          DELETE FROM significant_trades;
          DELETE FROM oi_snapshots;
          DELETE FROM whale_positions;
          DELETE FROM whale_deltas;
          DELETE FROM trading_signals;
        `);
        this.db
          .prepare('INSERT OR REPLACE INTO system_meta (key, value) VALUES (?, ?)')
          .run('schema_edition', CURRENT_SCHEMA_EDITION);
      });
      wipeTx();
      this.db.pragma('incremental_vacuum(500)');
    }

    // 升级至 2.1 门控量化信号模型时，自动清除旧模型遗留的左侧逆势误报信号（保留真实K线与筹码历史）
    const sigVerRow = this.db
      .prepare('SELECT value FROM system_meta WHERE key = ?')
      .get('signal_model_version') as { value: string } | undefined;

    if (!sigVerRow || sigVerRow.value !== CURRENT_SIGNAL_MODEL_VERSION) {
      this.db.exec('DELETE FROM trading_signals;');
      this.db
        .prepare('INSERT OR REPLACE INTO system_meta (key, value) VALUES (?, ?)')
        .run('signal_model_version', CURRENT_SIGNAL_MODEL_VERSION);
    }
  }

  public purgeExpiredData(retentionDays = 7): Record<string, number> {
    const nowMs = Date.now();
    const cutoff7dMs = nowMs - retentionDays * 86400 * 1000;
    const cutoff35dMs = nowMs - 35 * 86400 * 1000;
    const cutoff180dMs = nowMs - 180 * 86400 * 1000;

    const deletedCounts: Record<string, number> = {};
    const purgeTx = this.db.transaction(() => {
      deletedCounts.price_buckets = this.db
        .prepare('DELETE FROM price_buckets_hourly WHERE hour_ts < ?')
        .run(cutoff7dMs).changes;

      deletedCounts.klines = this.db
        .prepare(
          "DELETE FROM klines WHERE (interval NOT IN ('4h', '1d') AND open_time < ?) OR (interval = '4h' AND open_time < ?) OR (interval = '1d' AND open_time < ?)"
        )
        .run(cutoff7dMs, cutoff35dMs, cutoff180dMs).changes;

      deletedCounts.significant_trades = this.db
        .prepare('DELETE FROM significant_trades WHERE timestamp < ?')
        .run(cutoff7dMs).changes;

      deletedCounts.oi_snapshots = this.db
        .prepare('DELETE FROM oi_snapshots WHERE timestamp < ?')
        .run(cutoff7dMs).changes;

      deletedCounts.whale_deltas = this.db
        .prepare('DELETE FROM whale_deltas WHERE timestamp < ?')
        .run(cutoff7dMs).changes;

      deletedCounts.trading_signals = this.db
        .prepare('DELETE FROM trading_signals WHERE created_at < ?')
        .run(cutoff7dMs).changes;
    });

    purgeTx();
    this.db.pragma('incremental_vacuum(200)');
    this.lastCleanTimeMs = nowMs;
    return deletedCounts;
  }

  public getStorageHealth(): StorageHealthInfo {
    let sizeBytes = 0;
    if (fs.existsSync(this.dbPath)) {
      sizeBytes += fs.statSync(this.dbPath).size;
    }
    const walPath = `${this.dbPath}-wal`;
    if (fs.existsSync(walPath)) {
      sizeBytes += fs.statSync(walPath).size;
    }

    const countRow = (table: string): number => {
      const r = this.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt: number };
      return Number(r?.cnt || 0);
    };

    const spanRow = this.db
      .prepare(
        "SELECT MIN(open_time) AS oldest_ts, MAX(open_time) AS newest_ts FROM klines WHERE interval != '1d'"
      )
      .get() as { oldest_ts: number | null; newest_ts: number | null };

    const nowMs = Date.now();
    const oldestTs = spanRow?.oldest_ts ?? nowMs;
    const newestTs = spanRow?.newest_ts ?? nowMs;
    const collectedDays = Math.max(0, Number(((newestTs - oldestTs) / (86400 * 1000)).toFixed(2)));

    const storageCfg = configManager.getConfig().storage;
    const cleanInterval = Number(storageCfg.clean_interval_seconds || 3600);
    const nextCleanInSec = Math.max(
      0,
      Math.floor(this.lastCleanTimeMs / 1000 + cleanInterval - nowMs / 1000)
    );

    return {
      db_size_mb: Number((sizeBytes / (1024 * 1024)).toFixed(2)),
      retention_days: Number(storageCfg.retention_days || 7),
      collected_days: Math.min(7, collectedDays),
      last_clean_time_ms: this.lastCleanTimeMs,
      next_clean_in_seconds: nextCleanInSec,
      row_counts: {
        price_buckets: countRow('price_buckets_hourly'),
        klines: countRow('klines'),
        significant_trades: countRow('significant_trades'),
        whale_deltas: countRow('whale_deltas'),
        trading_signals: countRow('trading_signals'),
      },
    };
  }

  public close(): void {
    try {
      this.db.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

export const dbManager = new DatabaseManager();
