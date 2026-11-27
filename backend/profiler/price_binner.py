"""
自适应价格档位分箱器 (Dynamic Tick Binning)
根据币种当前价格区间或 7 天波动范围自动推算最清晰的规范化分箱步长（1 / 2 / 5 × 10^k 阶梯），
使分价位做多/做空柱状图始终稳定在 45 ~ 75 个直观易读的价格档位。
"""
from __future__ import annotations

import math


def compute_adaptive_bin_size(reference_price: float, price_range: float = 0.0, target_bins: int = 55) -> float:
    """
    计算符合人类看盘直觉的标准整倍数价格步长（如 100, 50, 10, 5, 1, 0.5, 0.1, 0.001）
    """
    if reference_price <= 0:
        return 1.0

    # 若尚未形成足够宽的价格波动区间，默认按现价 8% 振幅估算分箱粒度
    effective_span = price_range if price_range > reference_price * 0.012 else reference_price * 0.08
    raw_step = effective_span / max(15, target_bins)
    if raw_step <= 0:
        return 1.0

    exponent = math.floor(math.log10(raw_step))
    fraction = raw_step / (10 ** exponent)

    if fraction < 1.5:
        nice_fraction = 1.0
    elif fraction < 3.5:
        nice_fraction = 2.0
    elif fraction < 7.5:
        nice_fraction = 5.0
    else:
        nice_fraction = 10.0

    step = nice_fraction * (10 ** exponent)
    return round(step, 8) if step < 1.0 else round(step, 2)


def snap_to_bin(price: float, bin_size: float) -> float:
    """将任意成交价格向下对齐到所属的价格档位基准价"""
    if bin_size <= 0:
        return round(price, 4)
    idx = math.floor(price / bin_size)
    val = idx * bin_size
    decimals = max(0, -int(math.floor(math.log10(bin_size))) + 2) if bin_size < 1 else 2
    return round(val, decimals)
