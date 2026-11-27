"""
分价位多空合约筹码分布与拍卖市场理论 70% 价值区 (POC / VAH / VAL) 计算引擎
核心功能：
1. 将细粒度预聚合桶重采样对齐到当前视角（长线7天 / 短线日内）的最优价格阶梯；
2. 统计每一档价格上的【做多主动开仓合约额 vs 做空主动开仓合约额】与净主力沉淀；
3. 使用标准双指针成对扩展法严格计算 POC（最大筹码核心价）、VAH（价值区上轨阻力）与 VAL（价值区下轨支撑）；
4. 叠加当前盘口经防欺诈验证后的真买墙 / 真压盘墙标记，以及全窗口 4 象限持仓归因占比。
"""
from __future__ import annotations

from typing import Any, Dict, List

from backend.config import config_manager
from backend.profiler.price_binner import compute_adaptive_bin_size, snap_to_bin


def build_position_profile(
    raw_buckets: List[Dict[str, Any]],
    current_price: float,
    active_walls: List[Dict[str, Any]],
    target_bins: int = 50,
) -> Dict[str, Any]:
    """
    构建完整的分价位做多/做空合约分布与 70% 价值区结构
    """
    cfg = config_manager.get_section("microstructure")
    va_pct = float(cfg.get("value_area_pct", 0.70))

    if not raw_buckets or current_price <= 0:
        fallback_bin = compute_adaptive_bin_size(max(current_price, 100.0), target_bins=target_bins)
        return {
            "bin_size": fallback_bin,
            "poc_price": current_price,
            "vah_price": round(current_price * 1.015, 6),
            "val_price": round(current_price * 0.985, 6),
            "dominant_long_zone": round(current_price * 0.985, 6),
            "dominant_short_zone": round(current_price * 1.015, 6),
            "levels": [],
            "quadrant_summary": {
                "long_open_usd": 0.0,
                "short_open_usd": 0.0,
                "long_close_usd": 0.0,
                "short_close_usd": 0.0,
                "long_open_pct": 25.0,
                "short_open_pct": 25.0,
                "long_close_pct": 25.0,
                "short_close_pct": 25.0,
            },
        }

    prices = [float(b["price_bin"]) for b in raw_buckets if float(b["price_bin"]) > 0]
    min_p = min(prices) if prices else current_price * 0.96
    max_p = max(prices) if prices else current_price * 1.04
    span = max(max_p - min_p, current_price * 0.015)

    bin_size = compute_adaptive_bin_size(current_price, price_range=span, target_bins=target_bins)

    # 按计算出的规范化 bin_size 聚合所有筹码档位
    merged: Dict[float, Dict[str, float]] = {}
    tot_long_open = 0.0
    tot_short_open = 0.0
    tot_long_close = 0.0
    tot_short_close = 0.0

    for row in raw_buckets:
        p = snap_to_bin(float(row["price_bin"]), bin_size)
        cell = merged.setdefault(
            p,
            {
                "long_open_usd": 0.0,
                "short_open_usd": 0.0,
                "long_close_usd": 0.0,
                "short_close_usd": 0.0,
                "spot_buy_usd": 0.0,
                "spot_sell_usd": 0.0,
                "liq_long_usd": 0.0,
                "liq_short_usd": 0.0,
            },
        )
        lo = float(row.get("long_open_usd", 0.0))
        so = float(row.get("short_open_usd", 0.0))
        lc = float(row.get("long_close_usd", 0.0))
        sc = float(row.get("short_close_usd", 0.0))
        cell["long_open_usd"] += lo
        cell["short_open_usd"] += so
        cell["long_close_usd"] += lc
        cell["short_close_usd"] += sc
        cell["spot_buy_usd"] += float(row.get("spot_buy_usd", 0.0))
        cell["spot_sell_usd"] += float(row.get("spot_sell_usd", 0.0))
        cell["liq_long_usd"] += float(row.get("liq_long_usd", 0.0))
        cell["liq_short_usd"] += float(row.get("liq_short_usd", 0.0))

        tot_long_open += lo
        tot_short_open += so
        tot_long_close += lc
        tot_short_close += sc

    sorted_prices = sorted(merged.keys())
    row_totals = [
        merged[p]["long_open_usd"] + merged[p]["short_open_usd"] + merged[p]["long_close_usd"] + merged[p]["short_close_usd"]
        for p in sorted_prices
    ]
    grand_total = sum(row_totals)

    # 1. 定位 POC (Point of Control)
    if grand_total > 0 and row_totals:
        poc_idx = max(range(len(sorted_prices)), key=lambda idx: row_totals[idx])
    else:
        poc_idx = 0
    poc_price = sorted_prices[poc_idx] if sorted_prices else current_price

    # 2. 双指针成对扩展计算 70% 价值区 (VAL ~ VAH)
    target_vol = grand_total * va_pct
    acc_vol = row_totals[poc_idx] if row_totals else 0.0
    low_idx = poc_idx
    high_idx = poc_idx
    n_rows = len(sorted_prices)

    while acc_vol < target_vol and (low_idx > 0 or high_idx < n_rows - 1):
        up_vol = 0.0
        up_step = 0
        if high_idx < n_rows - 1:
            up_vol += row_totals[high_idx + 1]
            up_step = 1
            if high_idx + 2 < n_rows:
                up_vol += row_totals[high_idx + 2]
                up_step = 2

        down_vol = 0.0
        down_step = 0
        if low_idx > 0:
            down_vol += row_totals[low_idx - 1]
            down_step = 1
            if low_idx - 2 >= 0:
                down_vol += row_totals[low_idx - 2]
                down_step = 2

        if up_step > 0 and (up_vol >= down_vol or down_step == 0):
            for s in range(1, up_step + 1):
                acc_vol += row_totals[high_idx + s]
            high_idx += up_step
        elif down_step > 0:
            for s in range(1, down_step + 1):
                acc_vol += row_totals[low_idx - s]
            low_idx -= down_step
        else:
            break

    val_price = sorted_prices[low_idx] if sorted_prices else current_price * 0.985
    vah_price = sorted_prices[high_idx] if sorted_prices else current_price * 1.015

    # 3. 关联经防欺诈验证后的盘口真墙 / 冰山墙
    wall_by_bin: Dict[float, Dict[str, Any]] = {}
    for w in active_walls:
        if w.get("status") in ("CONFIRMED_WALL", "ICEBERG"):
            wb = snap_to_bin(float(w["price_level"]), bin_size)
            prev = wall_by_bin.get(wb)
            if not prev or float(w["visible_usd"]) > float(prev["visible_usd"]):
                wall_by_bin[wb] = w

    # 4. 组装每一档价格阶梯详情，并定位现价下方最强多头成本区 & 现价上方最强空头压制区
    max_side_usd = max(
        [max(merged[p]["long_open_usd"], merged[p]["short_open_usd"]) for p in sorted_prices] or [1.0]
    )
    avg_row_vol = (grand_total / n_rows) if n_rows > 0 else 1.0

    levels: List[Dict[str, Any]] = []
    best_below_long_price = val_price
    best_below_long_net = -1e18
    best_above_short_price = vah_price
    best_above_short_net = -1e18

    for idx, p in enumerate(sorted_prices):
        c = merged[p]
        long_usd = c["long_open_usd"] + 0.35 * c["spot_buy_usd"]
        short_usd = c["short_open_usd"] + 0.35 * c["spot_sell_usd"]
        net_usd = long_usd - short_usd
        row_sum = max(1.0, long_usd + short_usd)

        if p <= current_price * 1.002 and net_usd > best_below_long_net and long_usd > avg_row_vol * 0.35:
            best_below_long_net = net_usd
            best_below_long_price = p
        if p >= current_price * 0.998 and (-net_usd) > best_above_short_net and short_usd > avg_row_vol * 0.35:
            best_above_short_net = -net_usd
            best_above_short_price = p

        node_tag = "NORMAL"
        if idx == poc_idx:
            node_tag = "POC"
        elif row_totals[idx] >= avg_row_vol * 1.65:
            node_tag = "HVN"
        elif row_totals[idx] <= avg_row_vol * 0.35:
            node_tag = "LVN"

        wall_info = wall_by_bin.get(p)
        levels.append(
            {
                "price": p,
                "long_usd": round(long_usd, 2),
                "short_usd": round(short_usd, 2),
                "net_usd": round(net_usd, 2),
                "long_pct": round((long_usd / row_sum) * 100.0, 1),
                "short_pct": round((short_usd / row_sum) * 100.0, 1),
                "long_bar_ratio": round(min(1.0, long_usd / max(1.0, max_side_usd)), 4),
                "short_bar_ratio": round(min(1.0, short_usd / max(1.0, max_side_usd)), 4),
                "in_value_area": low_idx <= idx <= high_idx,
                "node_type": node_tag,
                "wall": wall_info,
            }
        )

    quad_sum = max(1.0, tot_long_open + tot_short_open + tot_long_close + tot_short_close)
    return {
        "bin_size": bin_size,
        "poc_price": poc_price,
        "vah_price": vah_price,
        "val_price": val_price,
        "dominant_long_zone": best_below_long_price,
        "dominant_short_zone": best_above_short_price,
        "levels": levels,
        "quadrant_summary": {
            "long_open_usd": round(tot_long_open, 2),
            "short_open_usd": round(tot_short_open, 2),
            "long_close_usd": round(tot_long_close, 2),
            "short_close_usd": round(tot_short_close, 2),
            "long_open_pct": round((tot_long_open / quad_sum) * 100.0, 1),
            "short_open_pct": round((tot_short_open / quad_sum) * 100.0, 1),
            "long_close_pct": round((tot_long_close / quad_sum) * 100.0, 1),
            "short_close_pct": round((tot_short_close / quad_sum) * 100.0, 1),
        },
    }
