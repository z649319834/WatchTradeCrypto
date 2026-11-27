"""
现价 ±3% 核心盘口追踪与挂单墙防欺诈过滤引擎 (Anti-Spoofing & Iceberg & VAMP/OBI)
借鉴 Flowsurface 与 HFTBacktest 内部机制：
1. 维护每个价格档位大额挂单的首次出现时间、峰值可见量与真实成交消耗量；
2. 计算存活时长指数权重 W_age = 1 - exp(-dt / tau)；
3. 当价格逼近至警戒圈内挂单骤减且无对应真实成交时，计算 Pull Ratio > 0.8 识别为 Spoofing 假墙；
4. 当某档位累计真实成交远超可见挂单仍未被击穿时，识别为 Iceberg 机构冰山护盘/压盘墙；
5. 计算交叉加权微观公允价 VAMP 与多层深度不平衡度 OBI。
"""
from __future__ import annotations

from collections import deque
import math
import threading
import time
from typing import Any, Deque, Dict, List, Optional, Tuple

from backend.config import config_manager
from backend.models import OrderbookWallState


class SymbolOrderbookTracker:
    """单币种现价 ±3% 盘口深度、真假墙状态机与 VAMP/OBI 计算器"""

    def __init__(self, symbol: str) -> None:
        self.symbol = symbol.upper()
        self._lock = threading.RLock()
        self.bids: Dict[float, float] = {}   # price -> qty
        self.asks: Dict[float, float] = {}   # price -> qty
        self.mid_price: float = 0.0
        self.last_update_id: int = 0
        # 追踪大单墙历史状态: (side, rounded_price) -> meta dict
        self._wall_meta: Dict[Tuple[str, float], Dict[str, Any]] = {}
        # 保留最近识破的 Spoofing 假墙事件供前端雷达展示
        self._recent_spoofs: Deque[OrderbookWallState] = deque(maxlen=25)

    def update_from_depth_snapshot(
        self, bids: List[List[float]], asks: List[List[float]], update_id: int = 0
    ) -> None:
        """
        使用最新盘口深度数据更新本地 ±3% 核心盘口，并驱动防欺诈状态机评估挂单骤减是否属于撤单逃跑
        """
        cfg = config_manager.get_section("microstructure")
        depth_pct = float(cfg.get("depth_range_pct", 0.03))
        wall_mult = float(cfg.get("wall_min_multiple", 3.5))
        approach_pct = float(cfg.get("spoof_approach_pct", 0.0018))
        spoof_ratio_thresh = float(cfg.get("spoof_pull_ratio", 0.80))
        now_ms = int(time.time() * 1000)

        with self._lock:
            if not bids or not asks:
                return
            best_bid = max(b[0] for b in bids if b[1] > 0) if any(b[1] > 0 for b in bids) else 0.0
            best_ask = min(a[0] for a in asks if a[1] > 0) if any(a[1] > 0 for a in asks) else 0.0
            if best_bid <= 0 or best_ask <= 0:
                return

            mid = (best_bid + best_ask) / 2.0
            self.mid_price = mid
            if update_id > 0:
                self.last_update_id = update_id

            min_p = mid * (1.0 - depth_pct)
            max_p = mid * (1.0 + depth_pct)

            new_bids = {round(float(p), 6): float(q) for p, q in bids if min_p <= float(p) <= mid * 1.001 and float(q) > 0}
            new_asks = {round(float(p), 6): float(q) for p, q in asks if mid * 0.999 <= float(p) <= max_p and float(q) > 0}

            all_qtys = list(new_bids.values()) + list(new_asks.values())
            avg_qty = (sum(all_qtys) / len(all_qtys)) if all_qtys else 1.0
            wall_threshold_qty = avg_qty * wall_mult

            # 1. 检查已追踪的大单墙是否发生未成交撤单逃跑 (Spoofing)
            for key in list(self._wall_meta.keys()):
                side, price = key
                meta = self._wall_meta[key]
                current_book = new_bids if side == "BID" else new_asks
                curr_qty = current_book.get(price, 0.0)
                prev_max = float(meta["max_qty"])
                traded_qty = float(meta["traded_qty"])

                # 过滤超出 ±3% 范围的过期档位
                if price < min_p or price > max_p:
                    del self._wall_meta[key]
                    continue

                dist_pct = abs(price - mid) / mid if mid > 0 else 1.0
                if dist_pct <= approach_pct * 2.5:
                    meta["was_approached"] = True

                # 若挂单量较峰值缩水超过 70%
                if prev_max > 0 and curr_qty < prev_max * 0.30:
                    vanished_qty = max(0.0, prev_max - curr_qty)
                    untraded_vanished = max(0.0, vanished_qty - traded_qty)
                    pull_ratio = untraded_vanished / vanished_qty if vanished_qty > 0 else 0.0

                    # 若曾进入逼近圈且 80%+ 消失量并非由成交消耗，判定为 Spoofing 诱单撤退
                    if meta.get("was_approached") and pull_ratio >= spoof_ratio_thresh:
                        age_sec = max(0.1, (now_ms - meta["first_seen_ms"]) / 1000.0)
                        spoof_item = OrderbookWallState(
                            price_level=price,
                            side=side,
                            visible_qty=curr_qty,
                            visible_usd=round(prev_max * price, 2),
                            max_visible_qty=prev_max,
                            traded_against_qty=traded_qty,
                            first_seen_ms=meta["first_seen_ms"],
                            age_seconds=round(age_sec, 1),
                            age_weight=0.0,
                            pull_ratio=round(pull_ratio, 3),
                            iceberg_ratio=round(traded_qty / prev_max, 2) if prev_max > 0 else 0.0,
                            status="SPOOF_PULLED",
                        )
                        self._recent_spoofs.appendleft(spoof_item)
                    del self._wall_meta[key]
                else:
                    meta["curr_qty"] = curr_qty
                    if curr_qty > prev_max:
                        meta["max_qty"] = curr_qty

            # 2. 扫描当前盘口新出现的候选大额挂单墙
            for side, book in (("BID", new_bids), ("ASK", new_asks)):
                for price, qty in book.items():
                    if qty >= wall_threshold_qty:
                        key = (side, price)
                        if key not in self._wall_meta:
                            self._wall_meta[key] = {
                                "first_seen_ms": now_ms,
                                "max_qty": qty,
                                "curr_qty": qty,
                                "traded_qty": 0.0,
                                "was_approached": abs(price - mid) / mid <= approach_pct * 2.0,
                            }

            self.bids = new_bids
            self.asks = new_asks

    def record_trade_execution(self, price: float, quantity: float, is_buyer_aggressor: bool) -> None:
        """
        当真实成交流水到达时，匹配最近邻挂单墙档位累加真实成交消耗量，用于识别机构冰山单
        """
        with self._lock:
            if not self._wall_meta or self.mid_price <= 0:
                return
            # 主动买单消耗的是 ASK 卖墙；主动卖单消耗的是 BID 买墙
            target_side = "ASK" if is_buyer_aggressor else "BID"
            tolerance = self.mid_price * 0.0006  # 0.06% 价格邻域匹配
            for (side, wall_price), meta in self._wall_meta.items():
                if side == target_side and abs(wall_price - price) <= tolerance:
                    meta["traded_qty"] = float(meta["traded_qty"]) + quantity

    def get_microstructure_snapshot(self) -> Dict[str, Any]:
        """
        计算并返回当前盘口微观推力（VAMP / OBI）以及经过防欺诈过滤后的真墙与近期识破假墙列表
        """
        cfg = config_manager.get_section("microstructure")
        tau = max(10.0, float(cfg.get("age_tau_seconds", 90.0)))
        iceberg_thresh = float(cfg.get("iceberg_fill_ratio", 1.50))
        now_ms = int(time.time() * 1000)

        with self._lock:
            sorted_bids = sorted(self.bids.items(), key=lambda x: x[0], reverse=True)[:20]
            sorted_asks = sorted(self.asks.items(), key=lambda x: x[0])[:20]

            if not sorted_bids or not sorted_asks:
                return {
                    "mid_price": self.mid_price,
                    "vamp_price": self.mid_price,
                    "vamp_bias_bps": 0.0,
                    "obi_top20": 0.0,
                    "active_walls": [],
                    "recent_spoofs": [s.to_dict() for s in list(self._recent_spoofs)[:8]],
                }

            # 计算前 10 档交叉加权 VAMP 与前 20 档深度 OBI
            top_n = min(10, len(sorted_bids), len(sorted_asks))
            cross_num = 0.0
            total_top_qty = 0.0
            for idx in range(top_n):
                b_p, b_q = sorted_bids[idx]
                a_p, a_q = sorted_asks[idx]
                cross_num += (b_p * a_q) + (a_p * b_q)
                total_top_qty += b_q + a_q

            mid = (sorted_bids[0][0] + sorted_asks[0][0]) / 2.0
            vamp = (cross_num / total_top_qty) if total_top_qty > 0 else mid
            vamp_bias_bps = ((vamp - mid) / mid) * 10000.0 if mid > 0 else 0.0

            sum_bid_20 = sum(q for _, q in sorted_bids)
            sum_ask_20 = sum(q for _, q in sorted_asks)
            denom = sum_bid_20 + sum_ask_20
            obi = ((sum_bid_20 - sum_ask_20) / denom) if denom > 0 else 0.0

            active_walls: List[Dict[str, Any]] = []
            for (side, price), meta in self._wall_meta.items():
                curr_qty = float(meta["curr_qty"])
                max_qty = max(curr_qty, float(meta["max_qty"]))
                traded_qty = float(meta["traded_qty"])
                age_sec = max(0.0, (now_ms - meta["first_seen_ms"]) / 1000.0)
                age_weight = 1.0 - math.exp(-age_sec / tau)
                iceberg_ratio = (traded_qty / max_qty) if max_qty > 0 else 0.0

                if iceberg_ratio >= iceberg_thresh and curr_qty > 0:
                    status = "ICEBERG"
                elif age_weight >= 0.55 or (traded_qty / max_qty >= 0.35 and curr_qty >= max_qty * 0.5):
                    status = "CONFIRMED_WALL"
                else:
                    status = "CANDIDATE"

                wall_state = OrderbookWallState(
                    price_level=price,
                    side=side,
                    visible_qty=round(curr_qty, 4),
                    visible_usd=round(curr_qty * price, 2),
                    max_visible_qty=round(max_qty, 4),
                    traded_against_qty=round(traded_qty, 4),
                    first_seen_ms=meta["first_seen_ms"],
                    age_seconds=round(age_sec, 1),
                    age_weight=round(age_weight, 3),
                    pull_ratio=0.0,
                    iceberg_ratio=round(iceberg_ratio, 2),
                    status=status,
                )
                active_walls.append(wall_state.to_dict())

            # 按经存活权重校准后的有效护盘/压盘金额排序
            active_walls.sort(
                key=lambda w: w["visible_usd"] * (1.5 if w["status"] == "ICEBERG" else max(0.2, w["age_weight"])),
                reverse=True,
            )

            return {
                "mid_price": round(mid, 6),
                "vamp_price": round(vamp, 6),
                "vamp_bias_bps": round(vamp_bias_bps, 2),
                "obi_top20": round(obi, 4),
                "active_walls": active_walls[:12],
                "recent_spoofs": [s.to_dict() for s in list(self._recent_spoofs)[:8]],
            }


class OrderbookRegistry:
    """多币种盘口追踪注册中心"""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._trackers: Dict[str, SymbolOrderbookTracker] = {}

    def get_tracker(self, symbol: str) -> SymbolOrderbookTracker:
        sym = symbol.upper()
        with self._lock:
            if sym not in self._trackers:
                self._trackers[sym] = SymbolOrderbookTracker(sym)
            return self._trackers[sym]


orderbook_registry = OrderbookRegistry()
