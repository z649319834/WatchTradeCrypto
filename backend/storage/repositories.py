"""
数据仓储读写封装模块
提供面向分价位多空桶、K线、OI 快照、巨鲸排行变动及买卖信号的高效读写方法。
"""
from __future__ import annotations

import json
import time
from typing import Any, Dict, List, Optional, Tuple

from backend.models import (
    ClusteredTradeEvent,
    DimensionBreakdown,
    KlineBar,
    TradingSignalRecord,
    WhaleDeltaEvent,
    WhalePositionRecord,
)
from backend.storage.db_manager import DatabaseManager, db_manager


class MarketRepository:
    """市场时序数据与分析结果持久化仓储"""

    def __init__(self, manager: DatabaseManager = db_manager) -> None:
        self._db = manager

    def upsert_klines(self, bars: List[KlineBar]) -> None:
        """批量插入或更新多周期 K 线"""
        if not bars:
            return
        sql = """
            INSERT INTO klines (
                symbol, market_type, interval, open_time, close_time,
                open, high, low, close, volume, quote_volume, taker_buy_quote
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(symbol, market_type, interval, open_time) DO UPDATE SET
                close_time = excluded.close_time,
                high = MAX(klines.high, excluded.high),
                low = MIN(klines.low, excluded.low),
                close = excluded.close,
                volume = excluded.volume,
                quote_volume = excluded.quote_volume,
                taker_buy_quote = excluded.taker_buy_quote
        """
        params = [
            (
                b.symbol, b.market_type, b.interval, b.open_time, b.close_time,
                b.open, b.high, b.low, b.close, b.volume, b.quote_volume, b.taker_buy_quote,
            )
            for b in bars
        ]
        self._db.execute_write_batch([(sql, params)])

    def get_klines(
        self, symbol: str, interval: str = "5m", market_type: str = "futures", limit: int = 300
    ) -> List[Dict[str, Any]]:
        """按时间升序获取指定周期的最新 K 线列表"""
        conn = self._db.get_connection()
        try:
            rows = conn.execute(
                """
                SELECT symbol, market_type, interval, open_time, close_time,
                       open, high, low, close, volume, quote_volume, taker_buy_quote
                FROM klines
                WHERE symbol = ? AND market_type = ? AND interval = ?
                ORDER BY open_time DESC
                LIMIT ?
                """,
                (symbol.upper(), market_type, interval, limit),
            ).fetchall()
            result = [dict(r) for r in reversed(rows)]
            return result
        finally:
            conn.close()

    def flush_bucket_increments(self, bucket_rows: List[Tuple[Any, ...]]) -> None:
        """
        原子累加写入“小时 × 价格分档”多空合约与现货成交桶
        bucket_rows 元组顺序:
        (symbol, hour_ts, price_bin, bin_size, long_open, short_open, long_close, short_close, spot_buy, spot_sell, liq_long, liq_short)
        """
        if not bucket_rows:
            return
        sql = """
            INSERT INTO price_buckets_hourly (
                symbol, hour_ts, price_bin, bin_size,
                long_open_usd, short_open_usd, long_close_usd, short_close_usd,
                spot_buy_usd, spot_sell_usd, liq_long_usd, liq_short_usd
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(symbol, hour_ts, price_bin) DO UPDATE SET
                long_open_usd = price_buckets_hourly.long_open_usd + excluded.long_open_usd,
                short_open_usd = price_buckets_hourly.short_open_usd + excluded.short_open_usd,
                long_close_usd = price_buckets_hourly.long_close_usd + excluded.long_close_usd,
                short_close_usd = price_buckets_hourly.short_close_usd + excluded.short_close_usd,
                spot_buy_usd = price_buckets_hourly.spot_buy_usd + excluded.spot_buy_usd,
                spot_sell_usd = price_buckets_hourly.spot_sell_usd + excluded.spot_sell_usd,
                liq_long_usd = price_buckets_hourly.liq_long_usd + excluded.liq_long_usd,
                liq_short_usd = price_buckets_hourly.liq_short_usd + excluded.liq_short_usd
        """
        self._db.execute_write_batch([(sql, bucket_rows)])

    def query_price_buckets(self, symbol: str, since_ms: int) -> List[Dict[str, Any]]:
        """聚合查询某币种自 since_ms 以来的分价位多空筹码分布"""
        conn = self._db.get_connection()
        try:
            rows = conn.execute(
                """
                SELECT price_bin,
                       MAX(bin_size) AS bin_size,
                       SUM(long_open_usd) AS long_open_usd,
                       SUM(short_open_usd) AS short_open_usd,
                       SUM(long_close_usd) AS long_close_usd,
                       SUM(short_close_usd) AS short_close_usd,
                       SUM(spot_buy_usd) AS spot_buy_usd,
                       SUM(spot_sell_usd) AS spot_sell_usd,
                       SUM(liq_long_usd) AS liq_long_usd,
                       SUM(liq_short_usd) AS liq_short_usd
                FROM price_buckets_hourly
                WHERE symbol = ? AND hour_ts >= ?
                GROUP BY price_bin
                ORDER BY price_bin ASC
                """,
                (symbol.upper(), since_ms),
            ).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()

    def insert_significant_trades(self, trades: List[ClusteredTradeEvent]) -> None:
        """保存聚簇大单与强平爆仓记录"""
        if not trades:
            return
        sql = """
            INSERT OR IGNORE INTO significant_trades (
                id, symbol, market_type, side, action_type, price, quantity,
                quote_volume, trade_count, slippage_ticks, is_whale_trade, is_liquidation, timestamp
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """
        params = [
            (
                t.id, t.symbol, t.market_type, t.side, t.action_type, t.price, t.quantity,
                t.quote_volume, t.trade_count, t.slippage_ticks,
                1 if t.is_whale_trade else 0, 1 if t.is_liquidation else 0, t.timestamp,
            )
            for t in trades
        ]
        self._db.execute_write_batch([(sql, params)])

    def get_significant_trades(
        self,
        symbol: Optional[str] = None,
        market_type: Optional[str] = None,
        only_whale: bool = False,
        only_liquidation: bool = False,
        min_usd: float = 0.0,
        limit: int = 200,
    ) -> List[Dict[str, Any]]:
        """按多维过滤条件查询历史大单与强平流水"""
        clauses = ["1=1"]
        args: List[Any] = []
        if symbol:
            clauses.append("symbol = ?")
            args.append(symbol.upper())
        if market_type and market_type in ("futures", "spot"):
            clauses.append("market_type = ?")
            args.append(market_type)
        if only_whale:
            clauses.append("is_whale_trade = 1")
        if only_liquidation:
            clauses.append("is_liquidation = 1")
        if min_usd > 0:
            clauses.append("quote_volume >= ?")
            args.append(min_usd)
        args.append(limit)

        where_str = " AND ".join(clauses)
        conn = self._db.get_connection()
        try:
            rows = conn.execute(
                f"""
                SELECT id, symbol, market_type, side, action_type, price, quantity,
                       quote_volume, trade_count, slippage_ticks, is_whale_trade, is_liquidation, timestamp
                FROM significant_trades
                WHERE {where_str}
                ORDER BY timestamp DESC
                LIMIT ?
                """,
                tuple(args),
            ).fetchall()
            result = []
            for r in rows:
                d = dict(r)
                d["is_whale_trade"] = bool(d["is_whale_trade"])
                d["is_liquidation"] = bool(d["is_liquidation"])
                result.append(d)
            return result
        finally:
            conn.close()

    def insert_oi_snapshot(
        self, symbol: str, timestamp: int, oi: float, oi_usd: float, funding_rate: float, ls_ratio: float
    ) -> None:
        """记录合约持仓量与资金费率快照"""
        sql = """
            INSERT OR REPLACE INTO oi_snapshots (
                symbol, timestamp, open_interest, open_interest_usd, funding_rate, long_short_ratio
            ) VALUES (?, ?, ?, ?, ?, ?)
        """
        self._db.execute_write_batch([(sql, [(symbol.upper(), timestamp, oi, oi_usd, funding_rate, ls_ratio)])])

    def get_oi_series(self, symbol: str, limit: int = 120) -> List[Dict[str, Any]]:
        """获取持仓量与费率时序列表"""
        conn = self._db.get_connection()
        try:
            rows = conn.execute(
                """
                SELECT symbol, timestamp, open_interest, open_interest_usd, funding_rate, long_short_ratio
                FROM oi_snapshots
                WHERE symbol = ?
                ORDER BY timestamp DESC
                LIMIT ?
                """,
                (symbol.upper(), limit),
            ).fetchall()
            return [dict(r) for r in reversed(rows)]
        finally:
            conn.close()

    def save_whale_positions_and_deltas(
        self, positions: List[WhalePositionRecord], deltas: List[WhaleDeltaEvent]
    ) -> None:
        """同步更新实名巨鲸最新持仓快照并追加调仓异动记录"""
        ops: List[Tuple[str, List[Tuple[Any, ...]]]] = []
        if positions:
            pos_sql = """
                INSERT INTO whale_positions (
                    address, symbol, label, win_rate, side, leverage, position_size,
                    position_usd, entry_price, liquidation_price, unrealized_pnl, latest_action, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(address, symbol) DO UPDATE SET
                    label = excluded.label,
                    win_rate = excluded.win_rate,
                    side = excluded.side,
                    leverage = excluded.leverage,
                    position_size = excluded.position_size,
                    position_usd = excluded.position_usd,
                    entry_price = excluded.entry_price,
                    liquidation_price = excluded.liquidation_price,
                    unrealized_pnl = excluded.unrealized_pnl,
                    latest_action = excluded.latest_action,
                    updated_at = excluded.updated_at
            """
            ops.append(
                (
                    pos_sql,
                    [
                        (
                            p.address, p.symbol, p.label, p.win_rate, p.side, p.leverage,
                            p.position_size, p.position_usd, p.entry_price, p.liquidation_price,
                            p.unrealized_pnl, p.latest_action, p.updated_at,
                        )
                        for p in positions
                    ],
                )
            )
        if deltas:
            delta_sql = """
                INSERT OR IGNORE INTO whale_deltas (
                    id, address, label, symbol, action, side, prev_usd, curr_usd,
                    delta_usd, entry_price, mark_price, timestamp
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """
            ops.append(
                (
                    delta_sql,
                    [
                        (
                            d.id, d.address, d.label, d.symbol, d.action, d.side,
                            d.prev_usd, d.curr_usd, d.delta_usd, d.entry_price, d.mark_price, d.timestamp,
                        )
                        for d in deltas
                    ],
                )
            )
        self._db.execute_write_batch(ops)

    def get_whale_positions(self, symbol: Optional[str] = None) -> List[Dict[str, Any]]:
        """获取按仓位价值降序排列的实名巨鲸当前持仓列表"""
        conn = self._db.get_connection()
        try:
            if symbol:
                rows = conn.execute(
                    "SELECT * FROM whale_positions WHERE symbol = ? AND position_usd > 0 ORDER BY position_usd DESC",
                    (symbol.upper(),),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM whale_positions WHERE position_usd > 0 ORDER BY position_usd DESC"
                ).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()

    def get_whale_deltas(
        self, symbol: Optional[str] = None, address: Optional[str] = None, limit: int = 100
    ) -> List[Dict[str, Any]]:
        """获取巨鲸调仓异动时间轴列表"""
        clauses = ["1=1"]
        args: List[Any] = []
        if symbol:
            clauses.append("symbol = ?")
            args.append(symbol.upper())
        if address:
            clauses.append("address = ?")
            args.append(address)
        args.append(limit)
        conn = self._db.get_connection()
        try:
            rows = conn.execute(
                f"SELECT * FROM whale_deltas WHERE {' AND '.join(clauses)} ORDER BY timestamp DESC LIMIT ?",
                tuple(args),
            ).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()

    def insert_signal(self, signal: TradingSignalRecord) -> None:
        """持久化一条长线或短线买卖信号"""
        sql = """
            INSERT OR REPLACE INTO trading_signals (
                id, symbol, horizon, grade, direction, total_score, trigger_price,
                entry_low, entry_high, stop_loss, take_profit_1, take_profit_2,
                risk_reward, summary, breakdown_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """
        breakdown_str = json.dumps(signal.breakdown.to_dict(), ensure_ascii=False)
        self._db.execute_write_batch(
            [
                (
                    sql,
                    [
                        (
                            signal.id, signal.symbol, signal.horizon, signal.grade, signal.direction,
                            signal.total_score, signal.trigger_price, signal.entry_low, signal.entry_high,
                            signal.stop_loss, signal.take_profit_1, signal.take_profit_2,
                            signal.risk_reward, signal.summary, breakdown_str, signal.created_at,
                        )
                    ],
                )
            ]
        )

    def get_signals(
        self,
        symbol: Optional[str] = None,
        horizon: Optional[str] = None,
        grade: Optional[str] = None,
        direction: Optional[str] = None,
        limit: int = 150,
    ) -> List[Dict[str, Any]]:
        """多条件查询历史与最新买卖决策信号"""
        clauses = ["1=1"]
        args: List[Any] = []
        if symbol:
            clauses.append("symbol = ?")
            args.append(symbol.upper())
        if horizon and horizon in ("LONG_TERM", "SHORT_TERM"):
            clauses.append("horizon = ?")
            args.append(horizon)
        if grade and grade in ("A", "B"):
            clauses.append("grade = ?")
            args.append(grade)
        if direction and direction in ("LONG", "SHORT"):
            clauses.append("direction = ?")
            args.append(direction)
        args.append(limit)

        conn = self._db.get_connection()
        try:
            rows = conn.execute(
                f"SELECT * FROM trading_signals WHERE {' AND '.join(clauses)} ORDER BY created_at DESC LIMIT ?",
                tuple(args),
            ).fetchall()
            out: List[Dict[str, Any]] = []
            for r in rows:
                item = dict(r)
                raw_json = item.pop("breakdown_json", "{}")
                try:
                    item["breakdown"] = json.loads(raw_json)
                except Exception:
                    item["breakdown"] = DimensionBreakdown(0, "", 0, "", 0, "", 0, "").to_dict()
                out.append(item)
            return out
        finally:
            conn.close()


market_repo = MarketRepository()
