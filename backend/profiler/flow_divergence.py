"""
现货 vs 永续合约双 CVD 背离检测与被动吸收（Effort vs. Result）分析模块
借鉴 Tucsky/aggr 与 zadescoxp/order-flow-screener 核心算法：
1. 根据 K 线中的 quote_volume 与 taker_buy_quote 计算精确的每根 K 线主动净差额 Delta = 2 * taker_buy - total_quote；
2. 分别累加构建【现货 CVD 曲线】与【合约 CVD 曲线】；
3. 动态计算 Z-Score 识别：
   - 现货吸筹看涨背离（价格走弱或合约恐慌砸盘，但现货 CVD 逆势抬升）
   - 合约诱多看跌背离（价格与合约 CVD 急拉，但现货 CVD 持续净卖出派发）
   - 被动多头吸收（主动卖盘 Z < -2.0 猛砸，但价格跌幅极窄）
   - 被动空头吸收（主动买盘 Z > +2.0 猛冲，但价格涨幅停滞收上影线）
"""
from __future__ import annotations

import math
from typing import Any, Dict, List


def compute_dual_cvd_and_absorption(
    futures_klines: List[Dict[str, Any]],
    spot_klines: List[Dict[str, Any]],
) -> Dict[str, Any]:
    """
    同步对齐合约与现货 K 线序列，输出双 CVD 副图序列与背离/吸收诊断结论
    """
    if not futures_klines:
        return {
            "series": [],
            "divergence_type": "NEUTRAL",
            "absorption_type": "NONE",
            "spot_net_delta": 0.0,
            "futures_net_delta": 0.0,
            "atr": 0.0,
            "sfp_signal": "NONE",
            "summary_text": "等待 K 线与双流数据初始化...",
        }

    spot_map = {int(k["open_time"]): k for k in spot_klines}

    perp_cvd = 0.0
    spot_cvd = 0.0
    series: List[Dict[str, Any]] = []
    perp_deltas: List[float] = []
    true_ranges: List[float] = []

    for idx, fk in enumerate(futures_klines):
        ts = int(fk["open_time"])
        f_quote = float(fk.get("quote_volume", 0.0))
        f_buy = float(fk.get("taker_buy_quote", f_quote * 0.5))
        f_delta = 2.0 * f_buy - f_quote
        perp_cvd += f_delta
        perp_deltas.append(f_delta)

        sk = spot_map.get(ts)
        if sk:
            s_quote = float(sk.get("quote_volume", 0.0))
            s_buy = float(sk.get("taker_buy_quote", s_quote * 0.5))
            s_delta = 2.0 * s_buy - s_quote
        else:
            s_delta = 0.0
        spot_cvd += s_delta

        high = float(fk["high"])
        low = float(fk["low"])
        prev_close = float(futures_klines[idx - 1]["close"]) if idx > 0 else float(fk["open"])
        tr = max(high - low, abs(high - prev_close), abs(low - prev_close))
        true_ranges.append(tr)

        series.append(
            {
                "time": int(ts // 1000),
                "open_time": ts,
                "futures_cvd": round(perp_cvd, 2),
                "spot_cvd": round(spot_cvd, 2),
                "futures_delta": round(f_delta, 2),
                "spot_delta": round(s_delta, 2),
            }
        )

    # 计算 14 周期 ATR（真实波动幅度）
    atr_window = true_ranges[-14:] if len(true_ranges) >= 14 else true_ranges
    atr = (sum(atr_window) / len(atr_window)) if atr_window else 0.0

    # 取最近 12 根 K 线评估现货 vs 合约双 CVD 背离
    win = min(12, len(futures_klines))
    recent_f = futures_klines[-win:]
    recent_s = series[-win:]
    price_diff = float(recent_f[-1]["close"]) - float(recent_f[0]["open"])
    f_cvd_diff = recent_s[-1]["futures_cvd"] - recent_s[0]["futures_cvd"]
    s_cvd_diff = recent_s[-1]["spot_cvd"] - recent_s[0]["spot_cvd"]

    divergence_type = "NEUTRAL"
    if s_cvd_diff > 0 and (price_diff <= 0 or f_cvd_diff < 0) and abs(s_cvd_diff) > abs(f_cvd_diff) * 0.15:
        divergence_type = "BULLISH_SPOT_ACCUMULATION"
    elif s_cvd_diff < 0 and price_diff > 0 and f_cvd_diff > 0:
        divergence_type = "BEARISH_PERP_BAIT"

    # 计算主动净成交量 Z-Score 检测最新 3 根 K 线的被动吸收（Effort vs. Result）
    absorption_type = "NONE"
    if len(perp_deltas) >= 20 and atr > 0:
        mean_d = sum(perp_deltas[-30:]) / len(perp_deltas[-30:])
        std_d = math.sqrt(sum((d - mean_d) ** 2 for d in perp_deltas[-30:]) / len(perp_deltas[-30:])) or 1.0
        for check_idx in range(-min(3, len(futures_klines)), 0):
            bar = futures_klines[check_idx]
            z_score = (perp_deltas[check_idx] - mean_d) / std_d
            body = abs(float(bar["close"]) - float(bar["open"]))
            lower_wick = min(float(bar["open"]), float(bar["close"])) - float(bar["low"])
            upper_wick = float(bar["high"]) - max(float(bar["open"]), float(bar["close"]))

            if z_score <= -1.8 and (body <= atr * 0.35 or lower_wick >= body * 1.2):
                absorption_type = "BULLISH_ABSORPTION"
            elif z_score >= 1.8 and (body <= atr * 0.35 or upper_wick >= body * 1.2):
                absorption_type = "BEARISH_ABSORPTION"

    # 检测右侧确认无重绘的 SFP（Swing Failure Pattern 假刺穿止损池迅速收回）
    sfp_signal = "NONE"
    if len(futures_klines) >= 18:
        prior_slice = futures_klines[-18:-2]
        swing_low = min(float(k["low"]) for k in prior_slice)
        swing_high = max(float(k["high"]) for k in prior_slice)
        last_two = futures_klines[-2:]
        for bar in last_two:
            low_p = float(bar["low"])
            high_p = float(bar["high"])
            close_p = float(bar["close"])
            if low_p < swing_low and close_p > swing_low:
                sfp_signal = "BULLISH_SFP_SWEEP"
            elif high_p > swing_high and close_p < swing_high:
                sfp_signal = "BEARISH_SFP_SWEEP"

    summary_parts: List[str] = []
    if divergence_type == "BULLISH_SPOT_ACCUMULATION":
        summary_parts.append("🟢 现货 CVD 逆势净流入（巨鲸现货逢低接盘，看涨背离）")
    elif divergence_type == "BEARISH_PERP_BAIT":
        summary_parts.append("🔴 合约单边急拉但现货趁机净卖出（警惕杠杆诱多假突破）")
    else:
        summary_parts.append("⚖️ 现货与合约资金流向基本同步")

    if absorption_type == "BULLISH_ABSORPTION":
        summary_parts.append("🛡️ 底部出现天量卖盘砸不穿（被动多头限价吸收）")
    elif absorption_type == "BEARISH_ABSORPTION":
        summary_parts.append("⚔️ 顶部出现大量买盘推不动（被动空头限价压制）")

    if sfp_signal == "BULLISH_SFP_SWEEP":
        summary_parts.append("⚡ 刚刚完成刺穿前低止损池并快速收回（SFP看涨反转）")
    elif sfp_signal == "BEARISH_SFP_SWEEP":
        summary_parts.append("⚡ 刚刚完成刺穿前高流动性并回落（SFP看跌反转）")

    return {
        "series": series,
        "divergence_type": divergence_type,
        "absorption_type": absorption_type,
        "spot_net_delta": round(s_cvd_diff, 2),
        "futures_net_delta": round(f_cvd_diff, 2),
        "atr": round(atr, 6),
        "sfp_signal": sfp_signal,
        "summary_text": "；".join(summary_parts),
    }
