/**
 * K 线趋势结构、均线斜率、Kaufman 效率系数 (ER)、RSI(14) 与右侧已收盘 K 线反转确认分析模块
 * 核心作用：
 * 1. 严格区分【单边多头趋势 BULL_TREND】、【单边空头趋势 BEAR_TREND】与【箱体震荡 RANGE_CHOP】；
 * 2. 防止在空头破位阴跌途中盲目将“价格跌破 VAL”误判为抄底机会（杜绝逆势接飞刀）；
 * 3. 仅基于已闭合 K 线检验下影线锤子线 / 看涨吞没 / 上影线流星线 / 看跌吞没右侧确认信号。
 */
import type { KlineBar, TrendStructureSnapshot } from '../types/domain.js';

function computeEmaSeries(values: number[], period: number): number[] {
  if (!values.length) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function computeRsi14(closes: number[], period = 14): number {
  if (closes.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss <= 1e-12) return 95;
  const rs = avgGain / avgLoss;
  return Number((100 - 100 / (1 + rs)).toFixed(1));
}

export function analyzeTrendStructure(bars: KlineBar[], currentPrice: number): TrendStructureSnapshot {
  if (bars.length < 15 || currentPrice <= 0) {
    return {
      regime: 'RANGE_CHOP',
      ema20: currentPrice,
      ema55: currentPrice,
      ema20_slope_pct: 0,
      rsi14: 50,
      efficiency_ratio: 0.2,
      last_closed_bull_confirm: false,
      last_closed_bear_confirm: false,
      recent_swing_high: currentPrice * 1.015,
      recent_swing_low: currentPrice * 0.985,
      summary_label: '震荡整理结构',
    };
  }

  const closes = bars.map((b) => Number(b.close));
  const ema20Arr = computeEmaSeries(closes, 20);
  const ema55Arr = computeEmaSeries(closes, Math.min(55, closes.length));

  const ema20 = ema20Arr[ema20Arr.length - 1];
  const ema55 = ema55Arr[ema55Arr.length - 1];
  const lookbackIdx = Math.max(0, ema20Arr.length - 6);
  const ema20Prev = ema20Arr[lookbackIdx];
  const ema20SlopePct = ema20Prev > 0 ? ((ema20 - ema20Prev) / ema20Prev) * 100 : 0;

  // 计算最近 16 根 K 线的 Kaufman 方向效率比 ER = |净位移| / 总路径长度
  const erWin = Math.min(16, closes.length - 1);
  const startIdx = closes.length - 1 - erWin;
  const netMove = Math.abs(closes[closes.length - 1] - closes[startIdx]);
  let sumPath = 0;
  for (let i = startIdx + 1; i < closes.length; i++) {
    sumPath += Math.abs(closes[i] - closes[i - 1]);
  }
  const efficiencyRatio = sumPath > 0 ? Number((netMove / sumPath).toFixed(3)) : 0;

  const rsi14 = computeRsi14(closes, 14);

  // 取最近已闭合的 K 线检验【真正的回调止跌 / 冲高受阻】右侧反转形态（严禁把顶部加速阳线误判为看涨企稳、把底部恐慌阴线误判为看跌受阻）
  const closedBars =
    bars.length >= 4 && bars[bars.length - 1].is_closed === false ? bars.slice(0, -1) : bars;
  const cIdx = closedBars.length - 1;
  const cLast = closedBars[cIdx];
  const cPrev = closedBars[Math.max(0, cIdx - 1)];
  const cBack3 = closedBars[Math.max(0, cIdx - 3)];

  const recent10 = closedBars.slice(-10);
  const hi10 = Math.max(...recent10.map((b) => b.high));
  const lo10 = Math.min(...recent10.map((b) => b.low));
  const span10 = Math.max(1e-9, hi10 - lo10);
  const lowPosIn10 = (cLast.low - lo10) / span10;
  const highPosIn10 = (cLast.high - lo10) / span10;

  const cRange = Math.max(1e-9, cLast.high - cLast.low);
  const cBody = Math.abs(cLast.close - cLast.open);
  const lowerWick = Math.min(cLast.open, cLast.close) - cLast.low;
  const upperWick = cLast.high - Math.max(cLast.open, cLast.close);

  // 右侧看涨企稳确认：必须处于近期回落低位区 (lowPosIn10 <= 0.38 且前序有回落)，出现长下影金针探底或“前阴后阳”真反包
  const hadPullback = cPrev.close < cBack3.close || cLast.low <= lo10 * 1.001;
  const isHammerBull =
    hadPullback &&
    lowPosIn10 <= 0.35 &&
    lowerWick >= cRange * 0.48 &&
    (cLast.close - cLast.low) / cRange >= 0.6;
  const isBullEngulf =
    hadPullback &&
    lowPosIn10 <= 0.4 &&
    cPrev.close < cPrev.open &&
    cLast.close > cLast.open &&
    cLast.close > cPrev.open &&
    cBody >= cRange * 0.45;
  const lastClosedBullConfirm =
    (isHammerBull || isBullEngulf) &&
    currentPrice >= cLast.low * 0.9995 &&
    rsi14 <= 58;

  // 右侧看跌受阻确认：必须处于近期反抽高位区 (highPosIn10 >= 0.62 且前序有上冲)，出现长上影流星线或“前阳后阴”真吞没
  const hadBounce = cPrev.close > cBack3.close || cLast.high >= hi10 * 0.999;
  const isShootingBear =
    hadBounce &&
    highPosIn10 >= 0.65 &&
    upperWick >= cRange * 0.48 &&
    (cLast.high - cLast.close) / cRange >= 0.6;
  const isBearEngulf =
    hadBounce &&
    highPosIn10 >= 0.6 &&
    cPrev.close > cPrev.open &&
    cLast.close < cLast.open &&
    cLast.close < cPrev.open &&
    cBody >= cRange * 0.45;
  const lastClosedBearConfirm =
    (isShootingBear || isBearEngulf) &&
    currentPrice <= cLast.high * 1.0005 &&
    rsi14 >= 42;

  const recent24 = closedBars.slice(-24);
  const recentSwingHigh = Math.max(...recent24.map((b) => b.high));
  const recentSwingLow = Math.min(...recent24.map((b) => b.low));

  // 判定趋势状态机
  let regime: TrendStructureSnapshot['regime'] = 'RANGE_CHOP';
  let summaryLabel = `箱体震荡 (RSI ${rsi14})`;

  const isBullAligned =
    currentPrice > ema20 &&
    ema20 >= ema55 * 0.999 &&
    ema20SlopePct > 0.04 &&
    efficiencyRatio >= 0.22;
  const isBearAligned =
    currentPrice < ema20 &&
    ema20 <= ema55 * 1.001 &&
    ema20SlopePct < -0.04 &&
    efficiencyRatio >= 0.22;

  if (isBullAligned) {
    regime = 'BULL_TREND';
    summaryLabel = `多头上升趋势 (EMA20>EMA55 · RSI ${rsi14})`;
  } else if (isBearAligned) {
    regime = 'BEAR_TREND';
    summaryLabel = `空头下行趋势 (EMA20<EMA55 · RSI ${rsi14})`;
  }

  return {
    regime,
    ema20,
    ema55,
    ema20_slope_pct: Number(ema20SlopePct.toFixed(3)),
    rsi14,
    efficiency_ratio: efficiencyRatio,
    last_closed_bull_confirm: lastClosedBullConfirm,
    last_closed_bear_confirm: lastClosedBearConfirm,
    recent_swing_high: recentSwingHigh,
    recent_swing_low: recentSwingLow,
    summary_label: summaryLabel,
  };
}
