"""
FastAPI REST API 与 WebSocket 全局实时推送路由定义
覆盖顶栏全局控制、交易流水监控、多空筹码分析、实名巨鲸追踪及长短线买卖信号决策四大功能域。
"""
from __future__ import annotations

import asyncio
import time
from typing import Any, Dict, List, Optional, Set

from fastapi import APIRouter, HTTPException, Query, WebSocket, WebSocketDisconnect
from pydantic import BaseModel

from backend.collector.market_collector import collector_service
from backend.config import config_manager
from backend.decision.resonance_engine import resonance_engine
from backend.microstructure.algo_footprint import algo_footprint_registry
from backend.microstructure.anti_spoofing import orderbook_registry
from backend.profiler.flow_divergence import compute_dual_cvd_and_absorption
from backend.profiler.volume_profile import build_position_profile
from backend.storage.db_manager import db_manager
from backend.storage.repositories import market_repo
from backend.storage.rolling_cleaner import rolling_cleaner

router = APIRouter()


class SymbolPayload(BaseModel):
    """新增监控币种请求体"""
    symbol: str


class ThresholdPayload(BaseModel):
    """更新大额买卖全局弹窗阈值请求体"""
    symbol: str = "default"
    threshold_usdt: float


class WebSocketHub:
    """前端 WebSocket 连接池与线程安全异步消息广播器"""

    def __init__(self) -> None:
        self._clients: Set[WebSocket] = set()
        self._loop: Optional[asyncio.AbstractEventLoop] = None

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        self._clients.add(ws)

    def disconnect(self, ws: WebSocket) -> None:
        self._clients.discard(ws)

    def broadcast_from_any_thread(self, event_type: str, data: Dict[str, Any]) -> None:
        """支持从后台采集协程或工作线程安全投递广播帧"""
        if not self._clients or self._loop is None or self._loop.is_closed():
            return
        message = {"type": event_type, "data": data, "ts": int(time.time() * 1000)}
        asyncio.run_coroutine_threadsafe(self._broadcast_async(message), self._loop)

    async def _broadcast_async(self, message: Dict[str, Any]) -> None:
        stale: List[WebSocket] = []
        for client in list(self._clients):
            try:
                await client.send_json(message)
            except Exception:
                stale.append(client)
        for dead in stale:
            self._clients.discard(dead)


ws_hub = WebSocketHub()


@router.websocket("/ws/stream")
async def websocket_stream(ws: WebSocket) -> None:
    """全局实时增量推送通道（成交流水、大额买卖提醒、巨鲸变动提醒、买卖信号）"""
    await ws_hub.connect(ws)
    try:
        while True:
            # 保持连接接收客户端心跳 ping
            msg = await ws.receive_text()
            if msg == "ping":
                await ws.send_json({"type": "pong", "ts": int(time.time() * 1000)})
    except WebSocketDisconnect:
        ws_hub.disconnect(ws)
    except Exception:
        ws_hub.disconnect(ws)


@router.get("/api/system/status")
async def get_system_status() -> Dict[str, Any]:
    """获取顶栏全局状态：监控币种、实时价格、大单阈值、连接健康度与 7 天滚动存储统计"""
    symbols = config_manager.get_symbols()
    storage_info = await asyncio.to_thread(db_manager.get_storage_health)
    tickers = []
    thresholds = {}
    for sym in symbols:
        price = collector_service.latest_prices.get(sym, 0.0)
        chg = collector_service.price_change_24h_pct.get(sym, 0.0)
        oi_info = collector_service.oi_state.get(sym, {})
        thresholds[sym] = config_manager.get_large_trade_threshold(sym)
        tickers.append(
            {
                "symbol": sym,
                "price": price,
                "change_24h_pct": chg,
                "funding_rate": oi_info.get("funding_rate", 0.0),
                "oi_change_pct": oi_info.get("oi_change_pct", 0.0),
            }
        )
    thresholds["default"] = config_manager.get_large_trade_threshold("default")
    return {
        "symbols": symbols,
        "tickers": tickers,
        "large_trade_thresholds": thresholds,
        "connection_mode": collector_service.connection_mode,
        "ws_latency_ms": collector_service.ws_latency_ms,
        "storage": storage_info,
    }


@router.post("/api/symbols/add")
async def add_monitored_symbol(payload: SymbolPayload) -> Dict[str, Any]:
    """动态添加新的常驻监听币种并立即回填近 7 天数据"""
    try:
        updated = config_manager.add_symbol(payload.symbol)
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err)) from err
    await collector_service.notify_symbols_changed(updated)
    return {"symbols": updated, "added": payload.symbol.strip().upper()}


@router.delete("/api/symbols/{symbol}")
async def remove_monitored_symbol(symbol: str) -> Dict[str, Any]:
    """移除常驻监听币种（至少保留 1 个币种）"""
    updated = config_manager.remove_symbol(symbol)
    await collector_service.notify_symbols_changed(updated)
    return {"symbols": updated}


@router.post("/api/settings/threshold")
async def update_large_trade_threshold(payload: ThresholdPayload) -> Dict[str, Any]:
    """动态调整大额主动买卖全局提醒阈值（USDT）"""
    val = config_manager.update_large_trade_threshold(payload.symbol, payload.threshold_usdt)
    return {"symbol": payload.symbol.upper(), "threshold_usdt": val}


@router.post("/api/storage/purge")
async def trigger_manual_purge() -> Dict[str, Any]:
    """手动立即触发一次 7 天过期数据清理与空间回收"""
    deleted = await asyncio.to_thread(rolling_cleaner.run_once)
    health = await asyncio.to_thread(db_manager.get_storage_health)
    return {"deleted": deleted, "storage": health}


@router.post("/api/storage/backfill")
async def trigger_manual_backfill() -> Dict[str, Any]:
    """手动触发所有自选币种近期 K 线与筹码缺口回填"""
    res = await collector_service.backfill_symbols(config_manager.get_symbols())
    return res


@router.get("/api/flow/{symbol}")
async def get_trade_flow_page_data(
    symbol: str,
    market_type: Optional[str] = Query(None),
    only_whale: bool = Query(False),
    only_liquidation: bool = Query(False),
    min_usd: float = Query(0.0),
) -> Dict[str, Any]:
    """
    【路由 Tab 1: 交易流水监控页 (/trade-flow)】聚合数据接口
    返回：5m/1h/24h 多空成交统计、过滤后的成交流水列表、盘口防欺诈真假墙及 TWAP/对倒算法指纹
    """
    sym = symbol.upper()
    now_ms = int(time.time() * 1000)

    # 1. 合并内存实时流水与数据库持久化显著大单
    mem_trades = [
        t for t in list(collector_service.live_trades)
        if t["symbol"] == sym
        and (not market_type or market_type == "all" or t["market_type"] == market_type)
        and (not only_whale or t["is_whale_trade"])
        and (not only_liquidation or t["is_liquidation"])
        and float(t["quote_volume"]) >= min_usd
    ]
    db_trades = await asyncio.to_thread(
        market_repo.get_significant_trades,
        sym,
        market_type if market_type and market_type != "all" else None,
        only_whale,
        only_liquidation,
        min_usd,
        180,
    )
    seen_ids = set()
    merged_trades: List[Dict[str, Any]] = []
    for item in mem_trades + db_trades:
        if item["id"] not in seen_ids:
            seen_ids.add(item["id"])
            merged_trades.append(item)
    merged_trades.sort(key=lambda x: x["timestamp"], reverse=True)
    merged_trades = merged_trades[:220]

    # 2. 基于 K 线与显著单统计近 1h 与 24h 主动买 vs 主动卖总额、净 CVD 与强平爆仓额
    f_5m = await asyncio.to_thread(market_repo.get_klines, sym, "5m", "futures", 12)
    f_1h = await asyncio.to_thread(market_repo.get_klines, sym, "1h", "futures", 24)
    buy_1h = sum(float(k["taker_buy_quote"]) for k in f_5m)
    tot_1h = sum(float(k["quote_volume"]) for k in f_5m)
    sell_1h = max(0.0, tot_1h - buy_1h)

    buy_24h = sum(float(k["taker_buy_quote"]) for k in f_1h)
    tot_24h = sum(float(k["quote_volume"]) for k in f_1h)
    sell_24h = max(0.0, tot_24h - buy_24h)

    sig_24h = await asyncio.to_thread(market_repo.get_significant_trades, sym, None, False, False, 0.0, 400)
    cutoff_24h = now_ms - 24 * 3600 * 1000
    whale_cnt_24h = sum(1 for t in sig_24h if t["timestamp"] >= cutoff_24h and t["is_whale_trade"])
    long_liq_24h = sum(float(t["quote_volume"]) for t in sig_24h if t["timestamp"] >= cutoff_24h and t["action_type"] == "LONG_LIQ")
    short_liq_24h = sum(float(t["quote_volume"]) for t in sig_24h if t["timestamp"] >= cutoff_24h and t["action_type"] == "SHORT_LIQ")

    # 3. 盘口防欺诈状态与算法拆单指纹
    micro = orderbook_registry.get_tracker(sym).get_microstructure_snapshot()
    oi_chg = float(collector_service.oi_state.get(sym, {}).get("oi_change_pct", 0.0))
    algo_fp = algo_footprint_registry.get_detector(sym).analyze(oi_chg).to_dict()

    return {
        "symbol": sym,
        "current_price": collector_service.latest_prices.get(sym, micro.get("mid_price", 0.0)),
        "summary": {
            "buy_1h_usd": round(buy_1h, 2),
            "sell_1h_usd": round(sell_1h, 2),
            "net_cvd_1h_usd": round(buy_1h - sell_1h, 2),
            "buy_24h_usd": round(buy_24h, 2),
            "sell_24h_usd": round(sell_24h, 2),
            "net_cvd_24h_usd": round(buy_24h - sell_24h, 2),
            "whale_count_24h": whale_cnt_24h,
            "long_liq_24h_usd": round(long_liq_24h, 2),
            "short_liq_24h_usd": round(short_liq_24h, 2),
        },
        "trades": merged_trades,
        "microstructure": micro,
        "algo_footprint": algo_fp,
    }


@router.get("/api/analysis/{symbol}")
async def get_position_analysis_data(
    symbol: str,
    horizon: str = Query("LONG_TERM", description="LONG_TERM(7天长线) | SHORT_TERM(日内短线)"),
    target_bins: int = Query(48, ge=20, le=90),
) -> Dict[str, Any]:
    """
    【路由 Tab 2: 多空筹码分析页 (/analysis)】全景数据接口
    返回：K线走势、双CVD背离副图、分价做多/做空双向柱状图、70%价值区、4象限归因与链上巨鲸成本印证
    """
    sym = symbol.upper()
    is_long_term = horizon.upper() == "LONG_TERM"
    interval = "1h" if is_long_term else "5m"
    k_limit = 168 if is_long_term else 192
    now_ms = int(time.time() * 1000)
    since_ms = now_ms - (7 * 86400 * 1000 if is_long_term else 18 * 3600 * 1000)

    f_klines = await asyncio.to_thread(market_repo.get_klines, sym, interval, "futures", k_limit)
    s_klines = await asyncio.to_thread(market_repo.get_klines, sym, interval, "spot", k_limit)
    cur_price = collector_service.latest_prices.get(
        sym, float(f_klines[-1]["close"]) if f_klines else 0.0
    )

    raw_buckets = await asyncio.to_thread(market_repo.query_price_buckets, sym, since_ms)
    if not raw_buckets and not is_long_term:
        raw_buckets = await asyncio.to_thread(market_repo.query_price_buckets, sym, now_ms - 7 * 86400 * 1000)

    micro = orderbook_registry.get_tracker(sym).get_microstructure_snapshot()
    profile = build_position_profile(raw_buckets, cur_price, micro["active_walls"], target_bins=target_bins)
    dual_cvd = compute_dual_cvd_and_absorption(f_klines, s_klines)
    whales = await asyncio.to_thread(market_repo.get_whale_positions, sym)
    signals = await asyncio.to_thread(market_repo.get_signals, sym, horizon.upper(), None, None, 30)
    oi_series = await asyncio.to_thread(market_repo.get_oi_series, sym, 80)

    whale_long_usd = sum(float(w["position_usd"]) for w in whales if w["side"] == "LONG")
    whale_short_usd = sum(float(w["position_usd"]) for w in whales if w["side"] == "SHORT")
    long_entries = [float(w["entry_price"]) * float(w["position_usd"]) for w in whales if w["side"] == "LONG" and float(w["entry_price"]) > 0]
    short_entries = [float(w["entry_price"]) * float(w["position_usd"]) for w in whales if w["side"] == "SHORT" and float(w["entry_price"]) > 0]
    avg_whale_long_px = round(sum(long_entries) / whale_long_usd, 4) if whale_long_usd > 0 and long_entries else 0.0
    avg_whale_short_px = round(sum(short_entries) / whale_short_usd, 4) if whale_short_usd > 0 and short_entries else 0.0

    return {
        "symbol": sym,
        "horizon": horizon.upper(),
        "interval": interval,
        "current_price": cur_price,
        "klines": [
            {
                "time": int(k["open_time"] // 1000),
                "open": k["open"],
                "high": k["high"],
                "low": k["low"],
                "close": k["close"],
                "volume": k["quote_volume"],
            }
            for k in f_klines
        ],
        "profile": profile,
        "dual_cvd": dual_cvd,
        "oi_series": oi_series,
        "whale_compare": {
            "long_total_usd": round(whale_long_usd, 2),
            "short_total_usd": round(whale_short_usd, 2),
            "avg_long_entry": avg_whale_long_px,
            "avg_short_entry": avg_whale_short_px,
            "whale_count": len(whales),
        },
        "signals": signals,
    }


@router.get("/api/whales")
async def get_whale_tracker_data(
    symbol: Optional[str] = Query(None),
    address: Optional[str] = Query(None),
) -> Dict[str, Any]:
    """
    【路由 Tab 3: 巨鲸动向监控页 (/whales)】数据接口
    返回：实名巨鲸多空总览指标、巨鲸持仓排行榜及加减仓实时异动时间轴
    """
    sym_filter = symbol.upper() if symbol and symbol.lower() != "all" else None
    positions = await asyncio.to_thread(market_repo.get_whale_positions, sym_filter)
    deltas = await asyncio.to_thread(market_repo.get_whale_deltas, sym_filter, address, 120)

    now_ms = int(time.time() * 1000)
    cutoff_24h = now_ms - 24 * 3600 * 1000
    long_total = sum(float(p["position_usd"]) for p in positions if p["side"] == "LONG")
    short_total = sum(float(p["position_usd"]) for p in positions if p["side"] == "SHORT")
    smart_long = sum(float(p["position_usd"]) for p in positions if p["side"] == "LONG" and float(p["win_rate"]) >= 0.75)
    smart_short = sum(float(p["position_usd"]) for p in positions if p["side"] == "SHORT" and float(p["win_rate"]) >= 0.75)

    net_delta_24h = 0.0
    events_24h = 0
    for d in deltas:
        if int(d["timestamp"]) >= cutoff_24h:
            events_24h += 1
            sign = 1.0 if d["side"] == "LONG" else -1.0
            net_delta_24h += float(d["delta_usd"]) * sign

    smart_tot = max(1.0, smart_long + smart_short)
    return {
        "summary": {
            "long_total_usd": round(long_total, 2),
            "short_total_usd": round(short_total, 2),
            "net_delta_24h_usd": round(net_delta_24h, 2),
            "smart_money_long_pct": round((smart_long / smart_tot) * 100.0, 1),
            "active_whale_count": len(positions),
            "delta_events_24h": events_24h,
        },
        "positions": positions,
        "deltas": deltas,
    }


@router.get("/api/signals/dashboard")
async def get_signals_decision_data(
    symbol: str = Query("BTCUSDT"),
    scope: str = Query("ALL", description="CURRENT(仅当前币种列表) | ALL(全自选币种汇总列表)"),
    grade: Optional[str] = Query(None),
    horizon: Optional[str] = Query(None),
    direction: Optional[str] = Query(None),
) -> Dict[str, Any]:
    """
    【路由 Tab 4: 买卖信号决策页 (/signals)】数据接口
    返回：当前币种【长线(天级) vs 短线(分钟级)】实时并列作战决策卡 + 支持多维筛选的信号总表
    """
    sym = symbol.upper()
    now_ms = int(time.time() * 1000)

    f_1h = await asyncio.to_thread(market_repo.get_klines, sym, "1h", "futures", 168)
    s_1h = await asyncio.to_thread(market_repo.get_klines, sym, "1h", "spot", 168)
    f_5m = await asyncio.to_thread(market_repo.get_klines, sym, "5m", "futures", 180)
    s_5m = await asyncio.to_thread(market_repo.get_klines, sym, "5m", "spot", 180)

    cur_price = collector_service.latest_prices.get(
        sym, float(f_5m[-1]["close"]) if f_5m else (float(f_1h[-1]["close"]) if f_1h else 0.0)
    )
    micro = orderbook_registry.get_tracker(sym).get_microstructure_snapshot()
    oi_chg = float(collector_service.oi_state.get(sym, {}).get("oi_change_pct", 0.0))
    algo_st = algo_footprint_registry.get_detector(sym).analyze(oi_chg)
    whales = await asyncio.to_thread(market_repo.get_whale_positions, sym)

    buckets_7d = await asyncio.to_thread(market_repo.query_price_buckets, sym, now_ms - 7 * 86400 * 1000)
    buckets_short = await asyncio.to_thread(market_repo.query_price_buckets, sym, now_ms - 18 * 3600 * 1000)

    prof_long = build_position_profile(buckets_7d, cur_price, micro["active_walls"], target_bins=48)
    flow_long = compute_dual_cvd_and_absorption(f_1h, s_1h)
    long_verdict = await asyncio.to_thread(
        resonance_engine.evaluate_horizon,
        sym, "LONG_TERM", cur_price, prof_long, flow_long, micro, algo_st, whales, True,
    )

    prof_short = build_position_profile(buckets_short or buckets_7d, cur_price, micro["active_walls"], target_bins=48)
    flow_short = compute_dual_cvd_and_absorption(f_5m, s_5m)
    short_verdict = await asyncio.to_thread(
        resonance_engine.evaluate_horizon,
        sym, "SHORT_TERM", cur_price, prof_short, flow_short, micro, algo_st, whales, True,
    )

    list_sym = sym if scope.upper() == "CURRENT" else None
    signals = await asyncio.to_thread(
        market_repo.get_signals, list_sym, horizon, grade, direction, 200
    )

    return {
        "symbol": sym,
        "long_term_verdict": long_verdict,
        "short_term_verdict": short_verdict,
        "signals": signals,
    }
