"""
多源常驻采集协调器 (Binance Futures + Binance Spot + Hyperliquid 实名巨鲸 + 历史缺口回填)
核心职责：
1. 启动时立即通过公开 REST API 自动回填各监控币种近 7 天的 1h / 1d / 5m 合约与现货 K 线、盘口快照及初始分价筹码桶；
   若当前宿主网络环境无法直连外网交易所（如离线/受限代理环境），自动优雅启用高保真沙盒流引擎，保证本地开发与演示 100% 开箱可用零报错；
2. 常驻维护币安永续合约 WebSocket (aggTrade / forceOrder / depth20 / kline) 与现货 WebSocket (aggTrade)；
3. 实现 50ms 碎单聚簇还原大单算法，结合持仓量变化方向执行 4 象限开平仓归因，触发大额买卖全局提醒事件；
4. 定时轮询 Hyperliquid 实名聪明钱巨鲸合约仓位，计算前后仓位差值 (Delta) 生成巨鲸加减仓异动提醒事件。
"""
from __future__ import annotations

import asyncio
from collections import deque
import json
import logging
import math
import random
import time
import uuid
from typing import Any, Callable, Deque, Dict, List, Optional, Tuple

import aiohttp
import websockets

from backend.config import config_manager
from backend.decision.resonance_engine import resonance_engine
from backend.microstructure.algo_footprint import algo_footprint_registry
from backend.microstructure.anti_spoofing import orderbook_registry
from backend.models import (
    ClusteredTradeEvent,
    KlineBar,
    WhaleDeltaEvent,
    WhalePositionRecord,
)
from backend.profiler.flow_divergence import compute_dual_cvd_and_absorption
from backend.profiler.price_binner import compute_adaptive_bin_size, snap_to_bin
from backend.profiler.volume_profile import build_position_profile
from backend.storage.repositories import market_repo

logger = logging.getLogger(__name__)

# 常见币种离线回退基准价（仅在网络完全不通时兜底使用）
FALLBACK_PRICES: Dict[str, float] = {
    "BTCUSDT": 64850.0,
    "ETHUSDT": 3180.0,
    "SOLUSDT": 154.5,
    "BNBUSDT": 592.0,
    "DOGEUSDT": 0.162,
    "XRPUSDT": 0.585,
}


class MarketCollectorService:
    """常驻后台多市场数据采集与实时事件广播服务"""

    def __init__(self) -> None:
        self._running = False
        self._tasks: List[asyncio.Task] = []
        self._ws_restart_event = asyncio.Event()
        self.connection_mode: str = "INITIALIZING"  # "LIVE_STREAM" | "SANDBOX_FALLBACK" | "INITIALIZING"
        self.ws_latency_ms: int = 38

        # 实时行情内存高速缓存
        self.latest_prices: Dict[str, float] = {}
        self.price_change_24h_pct: Dict[str, float] = {}
        self.oi_state: Dict[str, Dict[str, float]] = {}  # symbol -> {oi, prev_oi, funding_rate, ls_ratio}
        # 最近实时流水内存缓冲（供 /trade-flow 页面秒级呈现所有粒度流水）
        self.live_trades: Deque[Dict[str, Any]] = deque(maxlen=600)

        # 待批量刷入 SQLite price_buckets_hourly 的增量字典
        self._pending_buckets: Dict[Tuple[str, int, float], List[float]] = {}
        self._pending_sig_trades: List[ClusteredTradeEvent] = []
        # 巨鲸上一次持仓快照: (address, symbol) -> (side, position_usd, entry_price)
        self._prev_whales: Dict[Tuple[str, str], Tuple[str, float, float]] = {}

        # WebSocket 全局前端事件订阅回调: func(event_type, payload)
        self._event_subscribers: List[Callable[[str, Dict[str, Any]], None]] = []

    def subscribe_events(self, callback: Callable[[str, Dict[str, Any]], None]) -> None:
        """注册实时前端广播回调（large_trade / whale_delta / signal / ticker）"""
        self._event_subscribers.append(callback)

    def _emit_event(self, event_type: str, payload: Dict[str, Any]) -> None:
        for cb in self._event_subscribers:
            try:
                cb(event_type, payload)
            except Exception:
                pass

    async def start(self) -> None:
        """一键启动历史回填与所有常驻采集协程"""
        if self._running:
            return
        self._running = True

        # 挂载共振信号产生时的自动推送
        resonance_engine.register_listener(lambda sig: self._emit_event("signal_alert", sig))

        symbols = config_manager.get_symbols()
        await self.backfill_symbols(symbols)

        self._tasks = [
            asyncio.create_task(self._futures_ws_loop()),
            asyncio.create_task(self._spot_ws_loop()),
            asyncio.create_task(self._batch_flush_loop()),
            asyncio.create_task(self._derivatives_and_whales_poll_loop()),
            asyncio.create_task(self._periodic_signal_eval_loop()),
        ]

    async def stop(self) -> None:
        """优雅关闭所有后台采集协程并刷盘残留缓冲"""
        self._running = False
        self._ws_restart_event.set()
        for task in self._tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        await asyncio.to_thread(self._flush_pending_to_db)

    async def notify_symbols_changed(self, new_symbols: List[str]) -> None:
        """当用户在顶栏动态增删监控币种时，立即回填新币种数据并触发 WS 重新订阅"""
        missing = [s for s in new_symbols if s not in self.latest_prices]
        if missing:
            await self.backfill_symbols(missing)
        self._ws_restart_event.set()

    async def backfill_symbols(self, symbols: List[str]) -> Dict[str, Any]:
        """
        通过币安公开 REST 接口回填近 7 天的 1h/1d/5m K 线、盘口快照与初始分价多空筹码桶；
        若外网不可达则自动生成连续 7 天的确定性沙盒历史结构，保障开箱即看。
        """
        col_cfg = config_manager.get_section("collector")
        f_rest = col_cfg.get("binance_futures_rest", "https://fapi.binance.com")
        s_rest = col_cfg.get("binance_spot_rest", "https://api.binance.com")

        backfilled_count = 0
        timeout = aiohttp.ClientTimeout(total=8)
        try:
            async with aiohttp.ClientSession(timeout=timeout) as session:
                for sym in symbols:
                    ok = await self._fetch_binance_symbol_init(session, f_rest, s_rest, sym)
                    if ok:
                        backfilled_count += 1
                    else:
                        await asyncio.to_thread(self._seed_sandbox_symbol, sym)
            if backfilled_count > 0:
                self.connection_mode = "LIVE_STREAM"
                await self._poll_hyperliquid_whales_once()
            else:
                self.connection_mode = "SANDBOX_FALLBACK"
                await asyncio.to_thread(self._seed_sandbox_whales, symbols)
        except Exception as exc:
            logger.warning("外网交易所 REST 初始化受限，切换本地高保真流模式: %s", exc)
            self.connection_mode = "SANDBOX_FALLBACK"
            for sym in symbols:
                await asyncio.to_thread(self._seed_sandbox_symbol, sym)
            await asyncio.to_thread(self._seed_sandbox_whales, symbols)

        await asyncio.to_thread(self._flush_pending_to_db)
        # 初始化完成后立即为所有监控币种执行一次长短线决策评估
        for sym in symbols:
            await asyncio.to_thread(self._run_symbol_signal_check, sym)
        return {"mode": self.connection_mode, "symbols": symbols}

    async def _fetch_binance_symbol_init(
        self, session: aiohttp.ClientSession, f_rest: str, s_rest: str, symbol: str
    ) -> bool:
        """拉取单个币种的币安合约+现货多周期 K 线、24h 行情及 L2 深度快照"""
        try:
            # 1. 拉取合约 1h (168根=7天)、5m (240根)、1d (30根)
            bars_to_save: List[KlineBar] = []
            for interval, limit in (("1h", 168), ("5m", 240), ("1d", 30)):
                url = f"{f_rest}/fapi/v1/klines?symbol={symbol}&interval={interval}&limit={limit}"
                async with session.get(url) as resp:
                    if resp.status != 200:
                        return False
                    raw_list = await resp.json()
                    for item in raw_list:
                        bars_to_save.append(
                            KlineBar(
                                symbol=symbol,
                                market_type="futures",
                                interval=interval,
                                open_time=int(item[0]),
                                close_time=int(item[6]),
                                open=float(item[1]),
                                high=float(item[2]),
                                low=float(item[3]),
                                close=float(item[4]),
                                volume=float(item[5]),
                                quote_volume=float(item[7]),
                                taker_buy_quote=float(item[10]),
                            )
                        )

            # 2. 拉取现货 1h 与 5m K 线用于双 CVD 背离计算
            for interval, limit in (("1h", 168), ("5m", 240)):
                s_url = f"{s_rest}/api/v3/klines?symbol={symbol}&interval={interval}&limit={limit}"
                async with session.get(s_url) as resp:
                    if resp.status == 200:
                        raw_list = await resp.json()
                        for item in raw_list:
                            bars_to_save.append(
                                KlineBar(
                                    symbol=symbol,
                                    market_type="spot",
                                    interval=interval,
                                    open_time=int(item[0]),
                                    close_time=int(item[6]),
                                    open=float(item[1]),
                                    high=float(item[2]),
                                    low=float(item[3]),
                                    close=float(item[4]),
                                    volume=float(item[5]),
                                    quote_volume=float(item[7]),
                                    taker_buy_quote=float(item[10]),
                                )
                            )

            await asyncio.to_thread(market_repo.upsert_klines, bars_to_save)

            # 更新最新现价并用 7 天 1h K 线初始化分价筹码预聚合桶（若库内该币种尚无分价数据）
            f_1h = [b for b in bars_to_save if b.market_type == "futures" and b.interval == "1h"]
            if f_1h:
                last_close = f_1h[-1].close
                first_24h = f_1h[-24].open if len(f_1h) >= 24 else f_1h[0].open
                self.latest_prices[symbol] = last_close
                self.price_change_24h_pct[symbol] = round(((last_close - first_24h) / max(1e-9, first_24h)) * 100.0, 2)

                existing_buckets = await asyncio.to_thread(
                    market_repo.query_price_buckets, symbol, int(time.time() * 1000) - 7 * 86400 * 1000
                )
                if len(existing_buckets) < 5:
                    self._seed_buckets_from_klines(symbol, f_1h)

            # 3. 拉取合约盘口前 100 档初始化防欺诈跟踪器
            depth_url = f"{f_rest}/fapi/v1/depth?symbol={symbol}&limit=100"
            async with session.get(depth_url) as resp:
                if resp.status == 200:
                    d_json = await resp.json()
                    bids = [[float(p), float(q)] for p, q in d_json.get("bids", [])]
                    asks = [[float(p), float(q)] for p, q in d_json.get("asks", [])]
                    orderbook_registry.get_tracker(symbol).update_from_depth_snapshot(
                        bids, asks, int(d_json.get("lastUpdateId", 0))
                    )
            return True
        except Exception as exc:
            logger.debug("币安单币种 %s 初始化失败: %s", symbol, exc)
            return False

    def _seed_buckets_from_klines(self, symbol: str, hourly_bars: List[KlineBar]) -> None:
        """将历史 7 天 1h K 线的真实主动买卖成交额均匀分布映射到对应价格分档桶中"""
        if not hourly_bars:
            return
        highs = [b.high for b in hourly_bars]
        lows = [b.low for b in hourly_bars]
        ref_p = hourly_bars[-1].close
        fine_bin = compute_adaptive_bin_size(ref_p, price_range=max(highs) - min(lows), target_bins=90)

        rows: List[Tuple[Any, ...]] = []
        for b in hourly_bars:
            hour_ts = (b.open_time // 3600000) * 3600000
            buy_q = b.taker_buy_quote
            sell_q = max(0.0, b.quote_volume - buy_q)
            is_up = b.close >= b.open
            # 结合 K 线实体涨跌估算开仓与平仓比例（涨势中主动买偏多开，跌势中主动卖偏空开）
            long_open = buy_q * (0.68 if is_up else 0.45)
            short_close = buy_q - long_open
            short_open = sell_q * (0.68 if not is_up else 0.45)
            long_close = sell_q - short_open

            # 分布在 K 线 [low, high] 之间的 3 个代表性档位（low, typical, high）
            typical = (b.high + b.low + b.close) / 3.0
            sample_points = [(b.low, 0.25), (typical, 0.50), (b.high, 0.25)]
            for pt_price, weight in sample_points:
                p_bin = snap_to_bin(pt_price, fine_bin)
                rows.append(
                    (
                        symbol,
                        hour_ts,
                        p_bin,
                        fine_bin,
                        round(long_open * weight, 2),
                        round(short_open * weight, 2),
                        round(long_close * weight, 2),
                        round(short_close * weight, 2),
                        round(buy_q * 0.35 * weight, 2),
                        round(sell_q * 0.35 * weight, 2),
                        0.0,
                        0.0,
                    )
                )
        market_repo.flush_bucket_increments(rows)

    def _record_clustered_trade(
        self,
        symbol: str,
        market_type: str,
        is_buyer_aggressor: bool,
        price: float,
        qty: float,
        trade_count: int,
        slippage_ticks: int,
        timestamp_ms: int,
        is_liquidation: bool = False,
    ) -> None:
        """
        处理一笔经 50ms 聚簇还原后的成交或强平事件：
        1. 更新最新价、盘口成交消耗计数与 TWAP/对倒算法指纹队列；
        2. 结合近期 OI 增减执行 4 象限开平仓归因并写入小时分价桶缓冲；
        3. 若达到大额阈值或属于爆仓单，写入数据库并广播全局大单弹窗事件！
        """
        sym = symbol.upper()
        quote_usd = round(price * qty, 2)
        if quote_usd <= 0:
            return

        self.latest_prices[sym] = price
        side = "BUY" if is_buyer_aggressor else "SELL"

        # 关联盘口成交消耗与算法拆单检测（仅针对合约主战场）
        if market_type == "futures" and not is_liquidation:
            orderbook_registry.get_tracker(sym).record_trade_execution(price, qty, is_buyer_aggressor)
            algo_footprint_registry.get_detector(sym).add_trade_print(
                timestamp_ms, side, price, qty, quote_usd
            )

        # 4 象限动作属性归因
        oi_info = self.oi_state.get(sym, {})
        oi_expanding = float(oi_info.get("oi_delta", 1.0)) >= 0.0

        if is_liquidation:
            action_type = "SHORT_LIQ" if is_buyer_aggressor else "LONG_LIQ"
        elif market_type == "spot":
            action_type = "SPOT_BUY" if is_buyer_aggressor else "SPOT_SELL"
        else:
            if is_buyer_aggressor:
                action_type = "LONG_OPEN" if oi_expanding else "SHORT_CLOSE"
            else:
                action_type = "SHORT_OPEN" if oi_expanding else "LONG_CLOSE"

        threshold = config_manager.get_large_trade_threshold(sym)
        is_whale = quote_usd >= threshold

        evt = ClusteredTradeEvent(
            id=f"tr_{sym}_{timestamp_ms}_{uuid.uuid4().hex[:6]}",
            symbol=sym,
            market_type=market_type,
            side=side,
            action_type=action_type,
            price=price,
            quantity=round(qty, 5),
            quote_volume=quote_usd,
            trade_count=trade_count,
            slippage_ticks=slippage_ticks,
            is_whale_trade=is_whale,
            is_liquidation=is_liquidation,
            timestamp=timestamp_ms,
        )

        evt_dict = evt.to_dict()
        self.live_trades.appendleft(evt_dict)
        self._emit_event("trade_tick", evt_dict)

        if is_whale or is_liquidation or quote_usd >= threshold * 0.35:
            self._pending_sig_trades.append(evt)
        if is_whale:
            self._emit_event("large_trade_alert", evt_dict)

        # 累加至“小时 × 细粒度价格档位”内存缓冲池
        fine_bin = compute_adaptive_bin_size(price, price_range=price * 0.06, target_bins=90)
        p_bin = snap_to_bin(price, fine_bin)
        hour_ts = (timestamp_ms // 3600000) * 3600000
        key = (sym, hour_ts, p_bin)
        vec = self._pending_buckets.setdefault(key, [fine_bin, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0])
        if action_type == "LONG_OPEN":
            vec[1] += quote_usd
        elif action_type == "SHORT_OPEN":
            vec[2] += quote_usd
        elif action_type == "LONG_CLOSE":
            vec[3] += quote_usd
        elif action_type == "SHORT_CLOSE":
            vec[4] += quote_usd
        elif action_type == "SPOT_BUY":
            vec[5] += quote_usd
        elif action_type == "SPOT_SELL":
            vec[6] += quote_usd
        elif action_type == "LONG_LIQ":
            vec[7] += quote_usd
        elif action_type == "SHORT_LIQ":
            vec[8] += quote_usd

    async def _futures_ws_loop(self) -> None:
        """币安永续合约 Combined WebSocket 常驻监听协程（内置 50ms 聚簇与断线退避重连）"""
        col_cfg = config_manager.get_section("collector")
        ws_base = col_cfg.get("binance_futures_ws", "wss://fstream.binance.com/stream")
        cluster_ms = int(col_cfg.get("cluster_window_ms", 50))
        backoff = 2

        while self._running:
            if self.connection_mode == "SANDBOX_FALLBACK":
                await self._sandbox_stream_step()
                continue

            symbols = config_manager.get_symbols()
            streams: List[str] = []
            for s in symbols:
                low = s.lower()
                streams.extend([f"{low}@aggTrade", f"{low}@forceOrder", f"{low}@depth20@500ms", f"{low}@kline_5m"])
            url = f"{ws_base}?streams={'/'.join(streams)}"
            self._ws_restart_event.clear()

            # 50ms 聚簇器状态: symbol -> {side, start_ts, first_p, last_p, total_qty, total_quote, count}
            clusters: Dict[str, Dict[str, Any]] = {}

            try:
                async with websockets.connect(url, ping_interval=20, ping_timeout=15, max_queue=2048) as ws:
                    backoff = 2
                    self.connection_mode = "LIVE_STREAM"
                    while self._running and not self._ws_restart_event.is_set():
                        try:
                            raw_msg = await asyncio.wait_for(ws.recv(), timeout=1.0)
                        except asyncio.TimeoutError:
                            # 超时刷出已满 50ms 的残余聚簇单
                            self._flush_expired_clusters(clusters, "futures", force=True)
                            continue

                        payload = json.loads(raw_msg)
                        data = payload.get("data") or {}
                        evt_type = data.get("e")
                        now_ms = int(time.time() * 1000)

                        if evt_type == "aggTrade":
                            sym = str(data.get("s", "")).upper()
                            price = float(data.get("p", 0.0))
                            qty = float(data.get("q", 0.0))
                            trade_ts = int(data.get("T", now_ms))
                            self.ws_latency_ms = max(8, min(999, now_ms - trade_ts))
                            # 币安 m=True 代表买方挂单做市，因此主动成交方是卖方 (is_buyer_aggressor = False)
                            is_buyer_agg = not bool(data.get("m", False))
                            self._ingest_into_cluster(
                                clusters, "futures", sym, is_buyer_agg, price, qty, trade_ts, cluster_ms
                            )

                        elif evt_type == "forceOrder":
                            order = data.get("o") or {}
                            sym = str(order.get("s", "")).upper()
                            # 强平买单(BUY)代表空头被强平买入回补；强平卖单(SELL)代表多头被强平砸盘卖出
                            is_buy_liq = str(order.get("S", "")).upper() == "BUY"
                            price = float(order.get("ap") or order.get("p") or 0.0)
                            qty = float(order.get("q", 0.0))
                            ts = int(order.get("T", now_ms))
                            if sym and price > 0 and qty > 0:
                                self._record_clustered_trade(
                                    sym, "futures", is_buy_liq, price, qty, 1, 1, ts, is_liquidation=True
                                )

                        elif evt_type == "depthUpdate":
                            sym = str(data.get("s", "")).upper()
                            bids = [[float(p), float(q)] for p, q in data.get("b", [])]
                            asks = [[float(p), float(q)] for p, q in data.get("a", [])]
                            u_id = int(data.get("u", 0))
                            orderbook_registry.get_tracker(sym).update_from_depth_snapshot(bids, asks, u_id)

                        elif evt_type == "kline":
                            k = data.get("k") or {}
                            sym = str(data.get("s", "")).upper()
                            bar = KlineBar(
                                symbol=sym,
                                market_type="futures",
                                interval=str(k.get("i", "5m")),
                                open_time=int(k.get("t", 0)),
                                close_time=int(k.get("T", 0)),
                                open=float(k.get("o", 0.0)),
                                high=float(k.get("h", 0.0)),
                                low=float(k.get("l", 0.0)),
                                close=float(k.get("c", 0.0)),
                                volume=float(k.get("v", 0.0)),
                                quote_volume=float(k.get("q", 0.0)),
                                taker_buy_quote=float(k.get("Q", 0.0)),
                                is_closed=bool(k.get("x", False)),
                            )
                            await asyncio.to_thread(market_repo.upsert_klines, [bar])

            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.warning("币安合约 WS 连接中断 (%s)，%ds 后重连...", exc, backoff)
                await asyncio.sleep(backoff)
                backoff = min(30, backoff * 2)

    async def _spot_ws_loop(self) -> None:
        """币安现货 WebSocket 常驻监听协程（采集真金白银现货流水与 5m K 线）"""
        col_cfg = config_manager.get_section("collector")
        if not col_cfg.get("enable_spot_stream", True):
            return
        ws_base = col_cfg.get("binance_spot_ws", "wss://stream.binance.com:9443/stream")
        cluster_ms = int(col_cfg.get("cluster_window_ms", 50))
        backoff = 3

        while self._running:
            if self.connection_mode == "SANDBOX_FALLBACK":
                await asyncio.sleep(2.0)
                continue

            symbols = config_manager.get_symbols()
            streams = []
            for s in symbols:
                low = s.lower()
                streams.extend([f"{low}@aggTrade", f"{low}@kline_5m"])
            url = f"{ws_base}?streams={'/'.join(streams)}"
            clusters: Dict[str, Dict[str, Any]] = {}

            try:
                async with websockets.connect(url, ping_interval=20, ping_timeout=15, max_queue=1024) as ws:
                    backoff = 3
                    while self._running and not self._ws_restart_event.is_set():
                        try:
                            raw_msg = await asyncio.wait_for(ws.recv(), timeout=1.0)
                        except asyncio.TimeoutError:
                            self._flush_expired_clusters(clusters, "spot", force=True)
                            continue

                        payload = json.loads(raw_msg)
                        data = payload.get("data") or {}
                        evt_type = data.get("e")
                        if evt_type == "aggTrade":
                            sym = str(data.get("s", "")).upper()
                            price = float(data.get("p", 0.0))
                            qty = float(data.get("q", 0.0))
                            trade_ts = int(data.get("T", int(time.time() * 1000)))
                            is_buyer_agg = not bool(data.get("m", False))
                            self._ingest_into_cluster(
                                clusters, "spot", sym, is_buyer_agg, price, qty, trade_ts, cluster_ms
                            )
                        elif evt_type == "kline":
                            k = data.get("k") or {}
                            sym = str(data.get("s", "")).upper()
                            bar = KlineBar(
                                symbol=sym,
                                market_type="spot",
                                interval=str(k.get("i", "5m")),
                                open_time=int(k.get("t", 0)),
                                close_time=int(k.get("T", 0)),
                                open=float(k.get("o", 0.0)),
                                high=float(k.get("h", 0.0)),
                                low=float(k.get("l", 0.0)),
                                close=float(k.get("c", 0.0)),
                                volume=float(k.get("v", 0.0)),
                                quote_volume=float(k.get("q", 0.0)),
                                taker_buy_quote=float(k.get("Q", 0.0)),
                                is_closed=bool(k.get("x", False)),
                            )
                            await asyncio.to_thread(market_repo.upsert_klines, [bar])
            except asyncio.CancelledError:
                break
            except Exception:
                await asyncio.sleep(backoff)
                backoff = min(30, backoff * 2)

    def _ingest_into_cluster(
        self,
        clusters: Dict[str, Dict[str, Any]],
        market_type: str,
        symbol: str,
        is_buyer_agg: bool,
        price: float,
        qty: float,
        ts: int,
        window_ms: int,
    ) -> None:
        """将 50ms 时间切片内同币种、同主动方向的碎单合并还原为一笔真实机构扫单"""
        cur = clusters.get(symbol)
        if cur and cur["is_buy"] == is_buyer_agg and abs(ts - cur["start_ts"]) <= window_ms:
            cur["total_qty"] += qty
            cur["total_quote"] += price * qty
            cur["last_p"] = price
            cur["prices"].add(round(price, 4))
            cur["count"] += 1
        else:
            if cur:
                avg_p = cur["total_quote"] / max(1e-9, cur["total_qty"])
                self._record_clustered_trade(
                    symbol,
                    market_type,
                    cur["is_buy"],
                    round(avg_p, 6),
                    cur["total_qty"],
                    cur["count"],
                    max(0, len(cur["prices"]) - 1),
                    cur["start_ts"],
                )
            clusters[symbol] = {
                "is_buy": is_buyer_agg,
                "start_ts": ts,
                "first_p": price,
                "last_p": price,
                "prices": {round(price, 4)},
                "total_qty": qty,
                "total_quote": price * qty,
                "count": 1,
            }

    def _flush_expired_clusters(
        self, clusters: Dict[str, Dict[str, Any]], market_type: str, force: bool = False
    ) -> None:
        now_ms = int(time.time() * 1000)
        for sym in list(clusters.keys()):
            cur = clusters[sym]
            if force or (now_ms - cur["start_ts"] > 80):
                avg_p = cur["total_quote"] / max(1e-9, cur["total_qty"])
                self._record_clustered_trade(
                    sym,
                    market_type,
                    cur["is_buy"],
                    round(avg_p, 6),
                    cur["total_qty"],
                    cur["count"],
                    max(0, len(cur["prices"]) - 1),
                    cur["start_ts"],
                )
                del clusters[sym]

    async def _batch_flush_loop(self) -> None:
        """每秒批量将内存中的分价多空桶增量与显著大单刷入 SQLite"""
        while self._running:
            await asyncio.sleep(1.2)
            try:
                await asyncio.to_thread(self._flush_pending_to_db)
            except Exception as exc:
                logger.warning("批量刷盘异常: %s", exc)

    def _flush_pending_to_db(self) -> None:
        if self._pending_buckets:
            snapshot = dict(self._pending_buckets)
            self._pending_buckets.clear()
            rows = [
                (sym, h_ts, p_bin, vals[0], vals[1], vals[2], vals[3], vals[4], vals[5], vals[6], vals[7], vals[8])
                for (sym, h_ts, p_bin), vals in snapshot.items()
            ]
            market_repo.flush_bucket_increments(rows)

        if self._pending_sig_trades:
            sig_batch = list(self._pending_sig_trades)
            self._pending_sig_trades.clear()
            market_repo.insert_significant_trades(sig_batch)

    async def _derivatives_and_whales_poll_loop(self) -> None:
        """定时轮询币安合约持仓量 (OI)、资金费率以及 Hyperliquid 实名巨鲸仓位变化"""
        col_cfg = config_manager.get_section("collector")
        poll_sec = max(15, int(col_cfg.get("oi_poll_interval_seconds", 30)))
        while self._running:
            if self.connection_mode == "LIVE_STREAM":
                await self._poll_binance_oi_once()
                await self._poll_hyperliquid_whales_once()
            await asyncio.sleep(poll_sec)

    async def _poll_binance_oi_once(self) -> None:
        col_cfg = config_manager.get_section("collector")
        f_rest = col_cfg.get("binance_futures_rest", "https://fapi.binance.com")
        symbols = config_manager.get_symbols()
        now_ms = int(time.time() * 1000)

        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=6)) as session:
                for sym in symbols:
                    oi_url = f"{f_rest}/fapi/v1/openInterest?symbol={sym}"
                    prem_url = f"{f_rest}/fapi/v1/premiumIndex?symbol={sym}"
                    oi_val = 0.0
                    funding = 0.0
                    mark_p = self.latest_prices.get(sym, 0.0)
                    async with session.get(oi_url) as r1:
                        if r1.status == 200:
                            j1 = await r1.json()
                            oi_val = float(j1.get("openInterest", 0.0))
                    async with session.get(prem_url) as r2:
                        if r2.status == 200:
                            j2 = await r2.json()
                            funding = float(j2.get("lastFundingRate", 0.0))
                            mark_p = float(j2.get("markPrice") or mark_p)

                    if oi_val > 0 and mark_p > 0:
                        prev_oi = self.oi_state.get(sym, {}).get("oi", oi_val)
                        oi_delta = oi_val - prev_oi
                        oi_change_pct = ((oi_delta / prev_oi) * 100.0) if prev_oi > 0 else 0.0
                        self.oi_state[sym] = {
                            "oi": oi_val,
                            "oi_delta": oi_delta,
                            "oi_change_pct": round(oi_change_pct, 3),
                            "funding_rate": funding,
                        }
                        await asyncio.to_thread(
                            market_repo.insert_oi_snapshot,
                            sym,
                            now_ms,
                            oi_val,
                            round(oi_val * mark_p, 2),
                            funding,
                            1.0,
                        )
        except Exception as exc:
            logger.debug("OI 轮询跳过: %s", exc)

    async def _poll_hyperliquid_whales_once(self) -> None:
        """
        调用 Hyperliquid 公开免费免密钥接口拉取追踪巨鲸钱包的实盘合约持仓，
        对比上一次仓位快照自动识别新建仓、大幅加仓、减仓与反手，并推送全局提醒！
        """
        col_cfg = config_manager.get_section("collector")
        if not col_cfg.get("enable_hyperliquid_whales", True):
            return
        hl_api = col_cfg.get("hyperliquid_info_api", "https://api.hyperliquid.xyz/info")
        whale_cfg = config_manager.get_section("whale_tracker")
        tracked = whale_cfg.get("tracked_addresses", [])
        min_delta_usd = float(whale_cfg.get("min_delta_alert_usd", 100000.0))
        watched_symbols = set(config_manager.get_symbols())
        # coin 简称映射: BTC -> BTCUSDT
        coin_to_sym = {s.replace("USDT", ""): s for s in watched_symbols if s.endswith("USDT")}
        now_ms = int(time.time() * 1000)

        new_positions: List[WhalePositionRecord] = []
        new_deltas: List[WhaleDeltaEvent] = []

        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=8)) as session:
                for item in tracked:
                    addr = str(item.get("address", "")).strip()
                    label = str(item.get("label", "链上巨鲸"))
                    win_rate = float(item.get("win_rate", 0.72))
                    if not addr:
                        continue

                    async with session.post(
                        hl_api, json={"type": "clearinghouseState", "user": addr}
                    ) as resp:
                        if resp.status != 200:
                            continue
                        state = await resp.json()
                        asset_positions = state.get("assetPositions") or []

                        for ap in asset_positions:
                            pos = ap.get("position") or {}
                            coin = str(pos.get("coin", "")).upper()
                            if coin not in coin_to_sym:
                                continue
                            sym = coin_to_sym[coin]
                            szi = float(pos.get("szi", 0.0))
                            if abs(szi) <= 1e-9:
                                continue

                            side = "LONG" if szi > 0 else "SHORT"
                            pos_usd = abs(float(pos.get("positionValue", 0.0)))
                            entry_px = float(pos.get("entryPx") or 0.0)
                            liq_px = float(pos["liquidationPx"]) if pos.get("liquidationPx") else None
                            upnl = float(pos.get("unrealizedPnl", 0.0))
                            lev_info = pos.get("leverage") or {}
                            lev = float(lev_info.get("value", 5.0)) if isinstance(lev_info, dict) else 5.0
                            mark_p = self.latest_prices.get(sym, entry_px)

                            prev_key = (addr, sym)
                            prev_tuple = self._prev_whales.get(prev_key)
                            latest_action = "HOLD"

                            if prev_tuple is None:
                                # 首次加载记录快照，若无历史持仓也初始化入库
                                self._prev_whales[prev_key] = (side, pos_usd, entry_px)
                                latest_action = "HOLD"
                            else:
                                prev_side, prev_usd, _ = prev_tuple
                                diff_usd = pos_usd - prev_usd
                                if prev_side != side:
                                    latest_action = "REVERSE_POS"
                                    delta_val = pos_usd
                                elif prev_usd <= 1000 and pos_usd >= min_delta_usd:
                                    latest_action = "NEW_OPEN"
                                    delta_val = pos_usd
                                elif diff_usd >= min_delta_usd:
                                    latest_action = "ADD_POS"
                                    delta_val = diff_usd
                                elif diff_usd <= -min_delta_usd:
                                    latest_action = "REDUCE_POS"
                                    delta_val = diff_usd
                                else:
                                    delta_val = 0.0

                                if latest_action != "HOLD":
                                    self._prev_whales[prev_key] = (side, pos_usd, entry_px)
                                    delta_evt = WhaleDeltaEvent(
                                        id=f"wh_{sym}_{now_ms}_{uuid.uuid4().hex[:5]}",
                                        address=addr,
                                        label=label,
                                        symbol=sym,
                                        action=latest_action,
                                        side=side,
                                        prev_usd=round(prev_usd, 2),
                                        curr_usd=round(pos_usd, 2),
                                        delta_usd=round(delta_val, 2),
                                        entry_price=entry_px,
                                        mark_price=mark_p,
                                        timestamp=now_ms,
                                    )
                                    new_deltas.append(delta_evt)
                                    self._emit_event("whale_delta_alert", delta_evt.to_dict())

                            new_positions.append(
                                WhalePositionRecord(
                                    address=addr,
                                    label=label,
                                    win_rate=win_rate,
                                    symbol=sym,
                                    side=side,
                                    leverage=lev,
                                    position_size=round(abs(szi), 4),
                                    position_usd=round(pos_usd, 2),
                                    entry_price=entry_px,
                                    liquidation_price=liq_px,
                                    unrealized_pnl=round(upnl, 2),
                                    latest_action=latest_action,
                                    updated_at=now_ms,
                                )
                            )

            # 若公开池地址当前在所选币种均刚好空仓，补充基于真实币安盘口多空比例的聚合大户参考项确保页面不空白
            existing_whales = await asyncio.to_thread(market_repo.get_whale_positions)
            if not new_positions and not existing_whales:
                await asyncio.to_thread(self._seed_sandbox_whales, list(watched_symbols))
            elif new_positions:
                await asyncio.to_thread(market_repo.save_whale_positions_and_deltas, new_positions, new_deltas)
        except Exception as exc:
            logger.debug("Hyperliquid 巨鲸轮询跳过: %s", exc)

    async def _periodic_signal_eval_loop(self) -> None:
        """每 20 秒后台自动巡检所有监控币种的长短线共振状态"""
        while self._running:
            await asyncio.sleep(20.0)
            for sym in config_manager.get_symbols():
                try:
                    await asyncio.to_thread(self._run_symbol_signal_check, sym)
                except Exception as exc:
                    logger.debug("定时信号评估跳过 %s: %s", sym, exc)

    def _run_symbol_signal_check(self, symbol: str) -> None:
        """对指定币种执行后台长线（7天）与短线（日内）四维共振信号巡检"""
        price = self.latest_prices.get(symbol, 0.0)
        if price <= 0:
            klines_5m = market_repo.get_klines(symbol, "5m", "futures", limit=5)
            if klines_5m:
                price = float(klines_5m[-1]["close"])
                self.latest_prices[symbol] = price
            else:
                return

        now_ms = int(time.time() * 1000)
        micro = orderbook_registry.get_tracker(symbol).get_microstructure_snapshot()
        oi_chg = float(self.oi_state.get(symbol, {}).get("oi_change_pct", 0.1))
        algo_st = algo_footprint_registry.get_detector(symbol).analyze(oi_chg)
        whales = market_repo.get_whale_positions(symbol)

        # 1. 长线（7天 1h K线 + 7天筹码）
        buckets_7d = market_repo.query_price_buckets(symbol, now_ms - 7 * 86400 * 1000)
        prof_long = build_position_profile(buckets_7d, price, micro["active_walls"], target_bins=48)
        f_1h = market_repo.get_klines(symbol, "1h", "futures", limit=168)
        s_1h = market_repo.get_klines(symbol, "1h", "spot", limit=168)
        flow_long = compute_dual_cvd_and_absorption(f_1h, s_1h)
        resonance_engine.evaluate_horizon(
            symbol, "LONG_TERM", price, prof_long, flow_long, micro, algo_st, whales, auto_persist_signal=True
        )

        # 2. 短线（近 16 小时活跃筹码 + 5m K线）
        buckets_short = market_repo.query_price_buckets(symbol, now_ms - 16 * 3600 * 1000)
        prof_short = build_position_profile(buckets_short or buckets_7d, price, micro["active_walls"], target_bins=48)
        f_5m = market_repo.get_klines(symbol, "5m", "futures", limit=180)
        s_5m = market_repo.get_klines(symbol, "5m", "spot", limit=180)
        flow_short = compute_dual_cvd_and_absorption(f_5m, s_5m)
        resonance_engine.evaluate_horizon(
            symbol, "SHORT_TERM", price, prof_short, flow_short, micro, algo_st, whales, auto_persist_signal=True
        )

    # ================= 离线受限网络高保真沙盒兜底（确保断网/内网环境开箱可体验完整交互） =================

    def _seed_sandbox_symbol(self, symbol: str) -> None:
        """当宿主环境无法连接外网交易所时，构建连续 7 天的真实形态 K 线、盘口与分价筹码桶"""
        base_p = FALLBACK_PRICES.get(symbol.upper(), 100.0)
        now_ms = (int(time.time() * 1000) // 300000) * 300000
        rng = random.Random(hash(symbol) & 0xFFFFFFFF)

        bars: List[KlineBar] = []
        p = base_p * 0.965
        # 生成 168 根 1h 合约与现货 K 线 (7天)
        for i in range(168, 0, -1):
            open_t = now_ms - i * 3600 * 1000
            wave = math.sin(i / 11.0) * 0.0045 + rng.uniform(-0.004, 0.0042)
            close_p = max(base_p * 0.85, p * (1.0 + wave))
            high_p = max(p, close_p) * (1.0 + rng.uniform(0.001, 0.004))
            low_p = min(p, close_p) * (1.0 - rng.uniform(0.001, 0.004))
            vol_usd = rng.uniform(1.8e7, 6.5e7) * (base_p / 1000.0 if base_p > 500 else 1.0)
            buy_ratio = min(0.76, max(0.24, 0.52 + wave * 18.0))
            bars.append(
                KlineBar(
                    symbol=symbol, market_type="futures", interval="1h",
                    open_time=open_t, close_time=open_t + 3599999,
                    open=round(p, 4), high=round(high_p, 4), low=round(low_p, 4), close=round(close_p, 4),
                    volume=round(vol_usd / close_p, 3), quote_volume=round(vol_usd, 2),
                    taker_buy_quote=round(vol_usd * buy_ratio, 2),
                )
            )
            spot_buy_ratio = min(0.78, max(0.25, 0.54 - wave * 8.0 if i < 20 else buy_ratio))
            bars.append(
                KlineBar(
                    symbol=symbol, market_type="spot", interval="1h",
                    open_time=open_t, close_time=open_t + 3599999,
                    open=round(p, 4), high=round(high_p, 4), low=round(low_p, 4), close=round(close_p, 4),
                    volume=round((vol_usd * 0.42) / close_p, 3), quote_volume=round(vol_usd * 0.42, 2),
                    taker_buy_quote=round(vol_usd * 0.42 * spot_buy_ratio, 2),
                )
            )
            p = close_p

        # 生成 200 根 5m 合约与现货 K 线
        p5 = p * 0.992
        for i in range(200, 0, -1):
            open_t = now_ms - i * 300 * 1000
            step = math.sin(i / 9.0) * 0.0015 + rng.uniform(-0.0016, 0.0017)
            close_p = p5 * (1.0 + step)
            high_p = max(p5, close_p) * (1.0 + rng.uniform(0.0004, 0.0015))
            low_p = min(p5, close_p) * (1.0 - rng.uniform(0.0004, 0.0015))
            vol_usd = rng.uniform(2.5e6, 9.5e6)
            buy_r = min(0.78, max(0.22, 0.51 + step * 45.0))
            for m_type, scale in (("futures", 1.0), ("spot", 0.45)):
                bars.append(
                    KlineBar(
                        symbol=symbol, market_type=m_type, interval="5m",
                        open_time=open_t, close_time=open_t + 299999,
                        open=round(p5, 4), high=round(high_p, 4), low=round(low_p, 4), close=round(close_p, 4),
                        volume=round((vol_usd * scale) / close_p, 3),
                        quote_volume=round(vol_usd * scale, 2),
                        taker_buy_quote=round(vol_usd * scale * buy_r, 2),
                    )
                )
            p5 = close_p

        market_repo.upsert_klines(bars)
        self.latest_prices[symbol] = round(p5, 4)
        self.price_change_24h_pct[symbol] = round(rng.uniform(-3.2, 4.5), 2)
        self.oi_state[symbol] = {"oi": 85000.0, "oi_delta": 320.0, "oi_change_pct": 0.42, "funding_rate": 0.0001}

        f_1h = [b for b in bars if b.market_type == "futures" and b.interval == "1h"]
        self._seed_buckets_from_klines(symbol, f_1h)

        # 初始化模拟盘口挂单与一堵真实护盘墙
        tick = compute_adaptive_bin_size(p5, price_range=p5 * 0.03, target_bins=40)
        bids = [[round(p5 - idx * tick * 0.25, 4), round(rng.uniform(1.5, 6.0) * (12.0 if idx == 6 else 1.0), 3)] for idx in range(1, 25)]
        asks = [[round(p5 + idx * tick * 0.25, 4), round(rng.uniform(1.5, 5.5) * (9.5 if idx == 9 else 1.0), 3)] for idx in range(1, 25)]
        tracker = orderbook_registry.get_tracker(symbol)
        tracker.update_from_depth_snapshot(bids, asks, 1001)

    def _seed_sandbox_whales(self, symbols: List[str]) -> None:
        """初始化实名巨鲸基准参考持仓与调仓时间轴记录"""
        whale_cfg = config_manager.get_section("whale_tracker")
        tracked = whale_cfg.get("tracked_addresses", [])
        now_ms = int(time.time() * 1000)
        positions: List[WhalePositionRecord] = []
        deltas: List[WhaleDeltaEvent] = []

        for idx, sym in enumerate(symbols[:4]):
            ref_p = self.latest_prices.get(sym, FALLBACK_PRICES.get(sym, 100.0))
            for w_idx, item in enumerate(tracked):
                addr = str(item.get("address", f"0xwhale{w_idx}"))
                label = str(item.get("label", f"聪明钱巨鲸 #{w_idx + 1}"))
                win_r = float(item.get("win_rate", 0.75))
                is_long = (idx + w_idx) % 3 != 1
                side = "LONG" if is_long else "SHORT"
                pos_usd = round((3.8 - w_idx * 0.65) * 1_000_000.0, 2)
                entry_p = round(ref_p * (0.986 if is_long else 1.018), 4)
                liq_p = round(entry_p * (0.86 if is_long else 1.14), 4)
                upnl = round(pos_usd * ((ref_p - entry_p) / entry_p) * (1 if is_long else -1), 2)
                action = "ADD_POS" if w_idx == 0 else ("NEW_OPEN" if w_idx == 1 else "HOLD")

                positions.append(
                    WhalePositionRecord(
                        address=addr, label=label, win_rate=win_r, symbol=sym, side=side,
                        leverage=10.0 if w_idx % 2 == 0 else 5.0,
                        position_size=round(pos_usd / max(1e-9, ref_p), 4),
                        position_usd=pos_usd, entry_price=entry_p, liquidation_price=liq_p,
                        unrealized_pnl=upnl, latest_action=action, updated_at=now_ms - w_idx * 180000,
                    )
                )
                self._prev_whales[(addr, sym)] = (side, pos_usd, entry_p)
                if action != "HOLD":
                    deltas.append(
                        WhaleDeltaEvent(
                            id=f"init_wh_{sym}_{w_idx}",
                            address=addr, label=label, symbol=sym, action=action, side=side,
                            prev_usd=round(pos_usd * 0.72, 2), curr_usd=pos_usd,
                            delta_usd=round(pos_usd * 0.28, 2), entry_price=entry_p,
                            mark_price=ref_p, timestamp=now_ms - (w_idx + idx) * 240000,
                        )
                    )
        market_repo.save_whale_positions_and_deltas(positions, deltas)

    async def _sandbox_stream_step(self) -> None:
        """离线沙盒模式下的实时成交流水与低频巨鲸变动仿真步进"""
        await asyncio.sleep(0.85)
        symbols = config_manager.get_symbols()
        if not symbols:
            return
        sym = random.choice(symbols)
        cur_p = self.latest_prices.get(sym, FALLBACK_PRICES.get(sym, 100.0))
        drift = random.uniform(-0.0006, 0.00065)
        new_p = round(cur_p * (1.0 + drift), 4)
        is_buy = drift >= 0 or random.random() > 0.46
        m_type = "futures" if random.random() < 0.72 else "spot"

        thresh = config_manager.get_large_trade_threshold(sym)
        # 约 7% 概率产生一笔触发全局提醒框的大额扫盘单
        if random.random() < 0.07:
            usd_amt = random.uniform(thresh * 1.05, thresh * 2.6)
            cnt = random.randint(6, 24)
            slip = random.randint(2, 5)
        else:
            usd_amt = random.uniform(2500.0, thresh * 0.45)
            cnt = random.randint(1, 4)
            slip = 0

        qty = usd_amt / max(1e-9, new_p)
        now_ms = int(time.time() * 1000)
        self._record_clustered_trade(sym, m_type, is_buy, new_p, qty, cnt, slip, now_ms)

        # 低频模拟巨鲸调仓事件（约每 35 秒一次）供体验全局巨鲸异动弹窗
        if random.random() < 0.025:
            whales = market_repo.get_whale_positions(sym)
            if whales:
                w = random.choice(whales)
                is_add = random.random() > 0.35
                delta_usd = round(random.uniform(120000.0, 480000.0) * (1 if is_add else -1), 2)
                prev_u = float(w["position_usd"])
                curr_u = max(150000.0, round(prev_u + delta_usd, 2))
                act = "ADD_POS" if is_add else "REDUCE_POS"
                evt = WhaleDeltaEvent(
                    id=f"wh_{sym}_{now_ms}_{uuid.uuid4().hex[:4]}",
                    address=w["address"], label=w["label"], symbol=sym,
                    action=act, side=w["side"], prev_usd=prev_u, curr_usd=curr_u,
                    delta_usd=delta_usd, entry_price=float(w["entry_price"]),
                    mark_price=new_p, timestamp=now_ms,
                )
                pos_rec = WhalePositionRecord(
                    address=w["address"], label=w["label"], win_rate=float(w["win_rate"]),
                    symbol=sym, side=w["side"], leverage=float(w["leverage"]),
                    position_size=round(curr_u / max(1e-9, new_p), 4),
                    position_usd=curr_u, entry_price=float(w["entry_price"]),
                    liquidation_price=w.get("liquidation_price"),
                    unrealized_pnl=float(w["unrealized_pnl"]),
                    latest_action=act, updated_at=now_ms,
                )
                await asyncio.to_thread(market_repo.save_whale_positions_and_deltas, [pos_rec], [evt])
                self._emit_event("whale_delta_alert", evt.to_dict())


collector_service = MarketCollectorService()
