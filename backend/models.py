"""
全局标准化领域数据模型定义
涵盖：聚簇成交流水、分价位多空合约桶、盘口防欺诈挂单墙、算法指纹、实名巨鲸变动及四维共振买卖信号。
"""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any, Dict, List, Optional


@dataclass
class ClusteredTradeEvent:
    """
    经 50ms 时间切片聚簇还原后的成交或强平流水事件
    用于识别机构扫盘大单、计算现货/合约双 CVD 及四象限开平仓归因
    """
    id: str
    symbol: str
    market_type: str          # "futures" (永续合约) | "spot" (现货)
    side: str                 # "BUY" (主动吃卖盘) | "SELL" (主动砸买盘)
    action_type: str          # "LONG_OPEN" | "SHORT_OPEN" | "LONG_CLOSE" | "SHORT_CLOSE" | "SPOT_BUY" | "SPOT_SELL" | "LONG_LIQ" | "SHORT_LIQ"
    price: float
    quantity: float
    quote_volume: float       # 成交金额 (USDT)
    trade_count: int          # 聚簇包含的子碎单笔数
    slippage_ticks: int       # 该笔扫单瞬间穿透的价格档位数
    is_whale_trade: bool      # 是否达到大额扫盘阈值
    is_liquidation: bool      # 是否为合约强平爆仓单
    timestamp: int            # 毫秒时间戳

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class KlineBar:
    """多周期标准 K 线数据（1m / 1h / 1d）"""
    symbol: str
    interval: str             # "1m" | "5m" | "1h" | "1d"
    open_time: int
    close_time: int
    open: float
    high: float
    low: float
    close: float
    volume: float
    quote_volume: float
    taker_buy_quote: float    # 主动买成交额 (USDT)，用于历史 K 线快速反推 CVD
    market_type: str = "futures"
    is_closed: bool = True

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class OrderbookWallState:
    """
    微观盘口挂单墙防欺诈追踪状态 (Anti-Spoofing & Iceberg)
    """
    price_level: float
    side: str                 # "BID" (买盘支撑墙) | "ASK" (卖盘阻力墙)
    visible_qty: float        # 当前盘口可见挂单数量
    visible_usd: float        # 当前可见挂单价值 (USDT)
    max_visible_qty: float    # 生命周期内出现过的最大挂单量
    traded_against_qty: float # 价格触及时在该价位真实成交消耗的数量
    first_seen_ms: int        # 首次挂单时间戳
    age_seconds: float        # 已持续驻留秒数
    age_weight: float         # 存活时长指数平滑权重 [0.0 ~ 1.0]
    pull_ratio: float         # 价格逼近时的逃跑撤单率 [0.0 ~ 1.0]
    iceberg_ratio: float      # 冰山吸收补单倍数 (真实成交 / 最大可见挂单)
    status: str               # "CONFIRMED_WALL" (真墙) | "ICEBERG" (冰山暗盘) | "CANDIDATE" (观察中) | "SPOOF_PULLED" (已识破假单)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class AlgoFootprintState:
    """
    主力算法拆单指纹与庄家对倒刷量识别结果
    """
    pattern_type: str         # "TWAP_BUY" (机构拆单吸筹) | "TWAP_SELL" (机构拆单派发) | "WASH_TRADING" (疑似对倒刷量) | "NORMAL" (常规散户交投)
    confidence: float         # 指纹置信度 [0 ~ 100]
    interval_regularity: float # 时间间隔规律度评分 [0 ~ 1]
    lot_clustering: float     # 相同手数聚类度评分 [0 ~ 1]
    dominant_lot_size: float  # 高频重复出现的典型单笔数量
    summary_text: str         # 前端直接展示的白话诊断描述

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class WhalePositionRecord:
    """实名链上巨鲸（Hyperliquid / 大户池）当前持仓记录"""
    address: str
    label: str
    win_rate: float
    symbol: str
    side: str                 # "LONG" | "SHORT"
    leverage: float
    position_size: float      # 持仓币数量
    position_usd: float       # 持仓名义价值 (USD)
    entry_price: float        # 精确开仓均价
    liquidation_price: Optional[float]
    unrealized_pnl: float     # 当前未实现浮盈亏 (USD)
    latest_action: str        # "HOLD" | "NEW_OPEN" | "ADD_POS" | "REDUCE_POS" | "REVERSE_POS"
    updated_at: int

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class WhaleDeltaEvent:
    """巨鲸仓位变动异动事件（驱动巨鲸时间轴与右上角全局通知提醒框）"""
    id: str
    address: str
    label: str
    symbol: str
    action: str               # "NEW_OPEN" (新建仓) | "ADD_POS" (加仓) | "REDUCE_POS" (减仓) | "REVERSE_POS" (反手) | "CLOSE_ALL" (清仓)
    side: str                 # "LONG" | "SHORT"
    prev_usd: float
    curr_usd: float
    delta_usd: float          # 变动金额 (USD，加仓为正，减仓为负)
    entry_price: float
    mark_price: float
    timestamp: int

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class DimensionBreakdown:
    """四维 100 分制共振评分拆解明细（供前端 SignalExplainPopover 透明展示）"""
    location_score: int       # 维度1 [位置阵地 0~25]: 是否处于7天VAL/VAH或HVN筹码密集区
    location_reason: str
    position_score: int       # 维度2 [持仓归因 0~25]: 分价4象限真开仓占优度 + 链上巨鲸印证
    position_reason: str
    flow_cvd_score: int       # 维度3 [资金真伪 0~25]: 现货vs合约双CVD背离 + 被动吸收/爆仓出清
    flow_cvd_reason: str
    trigger_score: int        # 维度4 [微观扳机 0~25]: SFP插针收回 + 防欺诈真墙/VAMP/TWAP推力
    trigger_reason: str
    wash_penalty: int = 0     # 对倒刷量排雷扣分 (若检出对倒诱多则扣减 25~40 分)
    wash_warning: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class TradingSignalRecord:
    """长线（天级）/ 短线（分钟级）A/B 分级买卖决策信号"""
    id: str
    symbol: str
    horizon: str              # "LONG_TERM" (长线·天级) | "SHORT_TERM" (短线·分钟级)
    grade: str                # "A" (⭐强共振精选 >=80分) | "B" (📌常规参考 65~79分)
    direction: str            # "LONG" (建议做多买入) | "SHORT" (建议做空卖出)
    total_score: int          # 综合共振总分 [0 ~ 100]
    trigger_price: float      # 信号生成时现价
    entry_low: float          # 建议建仓区间下沿
    entry_high: float         # 建议建仓区间上沿
    stop_loss: float          # ATR + 结构失效止损价
    take_profit_1: float      # 第一目标止盈价 (TP1)
    take_profit_2: float      # 第二目标止盈价 (TP2)
    risk_reward: float        # 预期盈亏比 (R:R)
    summary: str              # 一句话核心触发摘要
    breakdown: DimensionBreakdown = field(default_factory=lambda: DimensionBreakdown(0, "", 0, "", 0, "", 0, ""))
    created_at: int = 0

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)
