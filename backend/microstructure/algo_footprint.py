"""
主力拆单算法指纹（TWAP）与庄家对倒刷量（Wash Trading）实时识别器
原理：
1. 统计滑动窗口内非零碎成交的时间间隔变异系数 (Interval Regularity) 与手数聚类集中度 (Lot-Size Clustering)；
2. 若高频等手数/等间隔单显著偏向单侧（净方向占比 > 72%）且伴随价格同向推进 -> 识别为机构 TWAP 拆单建仓/派发；
3. 若出现高频等手数买单与卖单交替互敲（买卖金额比接近 1:1，手数高度一致），但持仓量 OI 几乎无净增长 -> 识别为疑似庄家对倒刷量诱多/诱空！
"""
from __future__ import annotations

from collections import Counter, deque
import math
import threading
import time
from typing import Deque, Dict, Tuple

from backend.models import AlgoFootprintState


class SymbolAlgoFootprintDetector:
    """单币种成交流水算法指纹检测器"""

    def __init__(self, symbol: str) -> None:
        self.symbol = symbol.upper()
        self._lock = threading.RLock()
        # 存储最近 400 笔聚簇流水: (timestamp_ms, side, price, quantity, quote_usd)
        self._prints: Deque[Tuple[int, str, float, float, float]] = deque(maxlen=400)

    def add_trade_print(
        self, timestamp_ms: int, side: str, price: float, quantity: float, quote_usd: float
    ) -> None:
        """压入最新聚簇成交流水样本（忽略极微小粉尘散单）"""
        if quote_usd < 500.0:
            return
        with self._lock:
            self._prints.append((timestamp_ms, side.upper(), price, quantity, quote_usd))

    def analyze(self, recent_oi_change_pct: float = 0.0) -> AlgoFootprintState:
        """分析最近 10 分钟内的成交序列是否存在 TWAP 机构机器人或对倒刷量指纹"""
        now_ms = int(time.time() * 1000)
        cutoff_ms = now_ms - 10 * 60 * 1000

        with self._lock:
            samples = [p for p in self._prints if p[0] >= cutoff_ms]

        if len(samples) < 18:
            return AlgoFootprintState(
                pattern_type="NORMAL",
                confidence=0.0,
                interval_regularity=0.0,
                lot_clustering=0.0,
                dominant_lot_size=0.0,
                summary_text="当前为常规市场散户与做市自由交投，未见明显算法拆单或对倒异常。",
            )

        # 1. 计算相邻成交时间间隔规律度 (1 / (1 + CV))
        intervals = [
            max(1, samples[i][0] - samples[i - 1][0]) / 1000.0
            for i in range(1, len(samples))
            if samples[i][0] >= samples[i - 1][0]
        ]
        if intervals:
            mean_dt = sum(intervals) / len(intervals)
            variance = sum((dt - mean_dt) ** 2 for dt in intervals) / len(intervals)
            std_dt = math.sqrt(variance)
            cv = (std_dt / mean_dt) if mean_dt > 0 else 2.0
            interval_regularity = max(0.0, min(1.0, 1.0 / (1.0 + 0.65 * cv)))
        else:
            interval_regularity = 0.0

        # 2. 计算成交手数聚类集中度（按有效数字 2 位归桶，抓等手数拆单）
        def _round_lot(qty: float) -> float:
            if qty <= 0:
                return 0.0
            mag = 10 ** (math.floor(math.log10(qty)) - 1)
            return round(round(qty / mag) * mag, 6)

        lot_buckets = [_round_lot(s[3]) for s in samples if s[3] > 0]
        counter = Counter(lot_buckets)
        dominant_lot, top_count = counter.most_common(1)[0] if counter else (0.0, 0)
        # 统计前两大高频手数占总样本的比例
        top2_count = sum(c for _, c in counter.most_common(2))
        lot_clustering = min(1.0, (top2_count / len(samples)) * 1.45)

        # 3. 统计多空方向失衡比与价格净位移
        buy_usd = sum(s[4] for s in samples if s[1] == "BUY")
        sell_usd = sum(s[4] for s in samples if s[1] == "SELL")
        total_usd = buy_usd + sell_usd
        buy_ratio = (buy_usd / total_usd) if total_usd > 0 else 0.5
        price_change_pct = ((samples[-1][2] - samples[0][2]) / samples[0][2]) if samples[0][2] > 0 else 0.0

        algo_intensity = 0.55 * lot_clustering + 0.45 * interval_regularity

        # 情况 A：疑似庄家双向高频对倒刷量（手数高度重复 + 买卖接近 1:1 交替对敲 + 真实持仓量 OI 不增长）
        alternating_flips = sum(
            1 for i in range(1, len(samples)) if samples[i][1] != samples[i - 1][1]
        )
        flip_rate = alternating_flips / max(1, len(samples) - 1)
        if (
            algo_intensity >= 0.48
            and 0.42 <= buy_ratio <= 0.58
            and flip_rate >= 0.55
            and abs(recent_oi_change_pct) < 0.35
        ):
            conf = min(96.0, round(algo_intensity * 115, 1))
            return AlgoFootprintState(
                pattern_type="WASH_TRADING",
                confidence=conf,
                interval_regularity=round(interval_regularity, 3),
                lot_clustering=round(lot_clustering, 3),
                dominant_lot_size=dominant_lot,
                summary_text=(
                    f"🚨 检测到高频等手数({dominant_lot})双向交替对敲，但真实合约持仓无净增长，"
                    f"疑似庄家对倒刷量制造虚假热度，系统已自动激活诱多排雷保护！"
                ),
            )

        # 情况 B：机构 TWAP 单向持续拆单买入吸筹
        if algo_intensity >= 0.45 and buy_ratio >= 0.68 and price_change_pct >= -0.002:
            conf = min(95.0, round((algo_intensity * 0.6 + buy_ratio * 0.4) * 105, 1))
            return AlgoFootprintState(
                pattern_type="TWAP_BUY",
                confidence=conf,
                interval_regularity=round(interval_regularity, 3),
                lot_clustering=round(lot_clustering, 3),
                dominant_lot_size=dominant_lot,
                summary_text=(
                    f"🤖 识别到机构 TWAP 买方拆单算法正在运行（典型拆单手数 ~{dominant_lot}，"
                    f"主动买占比 {buy_ratio * 100:.0f}%），大资金持续吸筹推升中。"
                ),
            )

        # 情况 C：机构 TWAP 单向持续拆单卖出派发
        if algo_intensity >= 0.45 and buy_ratio <= 0.32 and price_change_pct <= 0.002:
            conf = min(95.0, round((algo_intensity * 0.6 + (1.0 - buy_ratio) * 0.4) * 105, 1))
            return AlgoFootprintState(
                pattern_type="TWAP_SELL",
                confidence=conf,
                interval_regularity=round(interval_regularity, 3),
                lot_clustering=round(lot_clustering, 3),
                dominant_lot_size=dominant_lot,
                summary_text=(
                    f"🤖 识别到机构 TWAP 卖方拆单算法持续派发（典型拆单手数 ~{dominant_lot}，"
                    f"主动卖占比 {(1 - buy_ratio) * 100:.0f}%），上方存在程序化抛压。"
                ),
            )

        return AlgoFootprintState(
            pattern_type="NORMAL",
            confidence=round(algo_intensity * 50, 1),
            interval_regularity=round(interval_regularity, 3),
            lot_clustering=round(lot_clustering, 3),
            dominant_lot_size=dominant_lot,
            summary_text="交投节奏自然，未发现异常对倒刷量，多空按市场真实流动性博弈。",
        )


class AlgoFootprintRegistry:
    """多币种算法拆单指纹注册表"""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._detectors: Dict[str, SymbolAlgoFootprintDetector] = {}

    def get_detector(self, symbol: str) -> SymbolAlgoFootprintDetector:
        sym = symbol.upper()
        with self._lock:
            if sym not in self._detectors:
                self._detectors[sym] = SymbolAlgoFootprintDetector(sym)
            return self._detectors[sym]


algo_footprint_registry = AlgoFootprintRegistry()
