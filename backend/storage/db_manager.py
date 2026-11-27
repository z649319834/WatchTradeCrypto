"""
SQLite WAL 高性能存储管理器
采用 Write-Ahead Logging (WAL) 模式与内存队列定时批量事务提交，
保障多币种高频成交流水、分价多空预聚合桶与巨鲸快照并发读写零锁死。
"""
from __future__ import annotations

import os
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from backend.config import config_manager


class DatabaseManager:
    """本地 SQLite 7天滚动数据库连接与表结构管理类"""

    def __init__(self, db_path: Optional[Path] = None) -> None:
        self.db_path: Path = db_path or config_manager.get_db_path()
        self._write_lock = threading.RLock()
        self.last_clean_time_ms: int = int(time.time() * 1000)
        self._init_schema()

    def get_connection(self) -> sqlite3.Connection:
        """创建开启了 WAL 与行字典映射的 SQLite 连接"""
        os.makedirs(self.db_path.parent, exist_ok=True)
        conn = sqlite3.connect(str(self.db_path), timeout=15.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("PRAGMA temp_store=MEMORY;")
        conn.execute("PRAGMA cache_size=-16000;")  # 约 16MB 页缓存
        conn.execute("PRAGMA auto_vacuum=INCREMENTAL;")
        return conn

    def _init_schema(self) -> None:
        """初始化 7 天滚动存储核心表与复合索引"""
        with self._write_lock:
            conn = self.get_connection()
            try:
                conn.executescript(
                    """
                    -- 1. 按“小时切片 × 价格档位”预聚合的多空合约与现货筹码桶（核心高性能设计）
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

                    -- 2. 多周期 K 线表（支持 1m / 5m / 1h / 1d 及合约/现货）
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

                    -- 3. 大额扫盘流水与强平爆仓明细表（保留7天供流水页过滤与复盘）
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

                    -- 4. 合约持仓量 (Open Interest) 与资金费率时序快照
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

                    -- 5. 实名巨鲸最新持仓快照表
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

                    -- 6. 实名巨鲸调仓异动时间轴表（7天滚动保留）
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

                    -- 7. 长短线 A/B 分级买卖信号历史表（7天滚动保留）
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
                    """
                )
                conn.commit()
            finally:
                conn.close()

    def execute_write_batch(self, operations: List[Tuple[str, List[Tuple[Any, ...]]]]) -> None:
        """在单个写锁事务中批量执行多组 SQL 写入，极大降低磁盘 I/O"""
        if not operations:
            return
        with self._write_lock:
            conn = self.get_connection()
            try:
                with conn:
                    for sql, params_list in operations:
                        if params_list:
                            conn.executemany(sql, params_list)
            finally:
                conn.close()

    def purge_expired_data(self, retention_days: int = 7) -> Dict[str, int]:
        """
        执行 7 天周期滚动淘汰：清除所有早于 7 天的分价桶、分钟/小时K线、大单流水、巨鲸变动与历史信号
        注：日线 K 线额外多保留至 30 天以确保长线 ATR 预热稳定无偏差
        """
        now_ms = int(time.time() * 1000)
        cutoff_7d_ms = now_ms - retention_days * 86400 * 1000
        cutoff_30d_ms = now_ms - 30 * 86400 * 1000
        deleted_counts: Dict[str, int] = {}

        with self._write_lock:
            conn = self.get_connection()
            try:
                with conn:
                    cur = conn.execute("DELETE FROM price_buckets_hourly WHERE hour_ts < ?", (cutoff_7d_ms,))
                    deleted_counts["price_buckets"] = cur.rowcount

                    cur = conn.execute(
                        "DELETE FROM klines WHERE (interval != '1d' AND open_time < ?) OR (interval = '1d' AND open_time < ?)",
                        (cutoff_7d_ms, cutoff_30d_ms),
                    )
                    deleted_counts["klines"] = cur.rowcount

                    cur = conn.execute("DELETE FROM significant_trades WHERE timestamp < ?", (cutoff_7d_ms,))
                    deleted_counts["significant_trades"] = cur.rowcount

                    cur = conn.execute("DELETE FROM oi_snapshots WHERE timestamp < ?", (cutoff_7d_ms,))
                    deleted_counts["oi_snapshots"] = cur.rowcount

                    cur = conn.execute("DELETE FROM whale_deltas WHERE timestamp < ?", (cutoff_7d_ms,))
                    deleted_counts["whale_deltas"] = cur.rowcount

                    cur = conn.execute("DELETE FROM trading_signals WHERE created_at < ?", (cutoff_7d_ms,))
                    deleted_counts["trading_signals"] = cur.rowcount

                # 增量回收 SQLite 释放的数据页
                conn.execute("PRAGMA incremental_vacuum(200);")
                self.last_clean_time_ms = now_ms
            finally:
                conn.close()
        return deleted_counts

    def get_storage_health(self) -> Dict[str, Any]:
        """获取 7 天滚动数据库的占用体积、各表行数及时间跨度统计"""
        size_bytes = self.db_path.stat().st_size if self.db_path.exists() else 0
        wal_path = Path(f"{self.db_path}-wal")
        if wal_path.exists():
            size_bytes += wal_path.stat().st_size

        conn = self.get_connection()
        try:
            buckets_cnt = conn.execute("SELECT COUNT(*) FROM price_buckets_hourly").fetchone()[0]
            klines_cnt = conn.execute("SELECT COUNT(*) FROM klines").fetchone()[0]
            trades_cnt = conn.execute("SELECT COUNT(*) FROM significant_trades").fetchone()[0]
            whales_cnt = conn.execute("SELECT COUNT(*) FROM whale_deltas").fetchone()[0]
            signals_cnt = conn.execute("SELECT COUNT(*) FROM trading_signals").fetchone()[0]

            span_row = conn.execute(
                "SELECT MIN(open_time) AS oldest_ts, MAX(open_time) AS newest_ts FROM klines WHERE interval != '1d'"
            ).fetchone()
            oldest_ts = span_row["oldest_ts"] or int(time.time() * 1000)
            newest_ts = span_row["newest_ts"] or int(time.time() * 1000)
            collected_days = max(0.0, round((newest_ts - oldest_ts) / (86400 * 1000), 2))
        finally:
            conn.close()

        storage_cfg = config_manager.get_section("storage")
        clean_interval = int(storage_cfg.get("clean_interval_seconds", 3600))
        next_clean_in_sec = max(0, int((self.last_clean_time_ms / 1000 + clean_interval) - time.time()))

        return {
            "db_size_mb": round(size_bytes / (1024 * 1024), 2),
            "retention_days": int(storage_cfg.get("retention_days", 7)),
            "collected_days": min(7.0, collected_days),
            "last_clean_time_ms": self.last_clean_time_ms,
            "next_clean_in_seconds": next_clean_in_sec,
            "row_counts": {
                "price_buckets": buckets_cnt,
                "klines": klines_cnt,
                "significant_trades": trades_cnt,
                "whale_deltas": whales_cnt,
                "trading_signals": signals_cnt,
            },
        }


db_manager = DatabaseManager()
