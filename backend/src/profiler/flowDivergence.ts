/**
 * 现货 vs 永续合约双 CVD 归一化背离检测、被动吸收 (Effort vs Result) 与严格已收盘 SFP 检测模块
 * 核心修复：
 * 1. 引入成交总额归一化失衡阈值 (|Delta| / TotalVolume >= 3.5%)，根除微弱随机现货净买被误判为“看涨吸筹背离”的问题；
 * 2. 新增双市场共振净买 (SYNERGY_BULL_FLOW) 与双市场共振砸盘 (SYNERGY_BEAR_FLOW) 识别；
 * 3. SFP (假跌破/假突破收回) 仅检验已收盘确认 K 线且要求最新现价仍守住关键位，彻底杜绝盘中未收盘假插针误报。
 */
import type { DualCvdAnalysisResult, DualCvdPoint, KlineBar } from '../types/domain.js';

function roundNum(val: number, decimals: number): number {
  return Number(val.toFixed(decimals));
}

export function computeDualCvdAndAbsorption(
  futuresKlines: KlineBar[],
  spotKlines: KlineBar[]
): DualCvdAnalysisResult {
  if (!futuresKlines.length) {
    return {
      series: [],
      divergence_type: 'NEUTRAL',
      absorption_type: 'NONE',
      spot_net_delta: 0,
      futures_net_delta: 0,
      spot_imbalance_ratio: 0,
      futures_imbalance_ratio: 0,
      atr: 0,
      sfp_signal: 'NONE',
      summary_text: '等待实时 K 线与双流数据同步...',
    };
  }

  const spotMap = new Map<number, KlineBar>();
  for (const sk of spotKlines) {
    spotMap.set(Number(sk.open_time), sk);
  }

  let perpCvd = 0;
  let spotCvd = 0;
  const series: DualCvdPoint[] = [];
  const perpDeltas: number[] = [];
  const trueRanges: number[] = [];

  for (let idx = 0; idx < futuresKlines.length; idx++) {
    const fk = futuresKlines[idx];
    const ts = Number(fk.open_time);
    const fQuote = Number(fk.quote_volume || 0);
    const fBuy = Number(fk.taker_buy_quote ?? fQuote * 0.5);
    const fDelta = 2.0 * fBuy - fQuote;
    perpCvd += fDelta;
    perpDeltas.push(fDelta);

    const sk = spotMap.get(ts);
    let sDelta = 0;
    if (sk) {
      const sQuote = Number(sk.quote_volume || 0);
      const sBuy = Number(sk.taker_buy_quote ?? sQuote * 0.5);
      sDelta = 2.0 * sBuy - sQuote;
    }
    spotCvd += sDelta;

    const high = Number(fk.high);
    const low = Number(fk.low);
    const prevClose = idx > 0 ? Number(futuresKlines[idx - 1].close) : Number(fk.open);
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    trueRanges.push(tr);

    series.push({
      time: Math.floor(ts / 1000),
      open_time: ts,
      futures_cvd: roundNum(perpCvd, 2),
      spot_cvd: roundNum(spotCvd, 2),
      futures_delta: roundNum(fDelta, 2),
      spot_delta: roundNum(sDelta, 2),
    });
  }

  // 14 周期 ATR
  const atrSlice = trueRanges.length >= 14 ? trueRanges.slice(-14) : trueRanges;
  const atr = atrSlice.length ? atrSlice.reduce((a, b) => a + b, 0) / atrSlice.length : 0;

  // 取最近 12 根 K 线，按成交额归一化评估真实主动资金失衡度 (避免微弱噪音触发假背离)
  const win = Math.min(12, futuresKlines.length);
  const recentF = futuresKlines.slice(-win);
  const recentS = series.slice(-win);
  const priceDiff = Number(recentF[recentF.length - 1].close) - Number(recentF[0].open);
  const priceChgPct =
    Number(recentF[0].open) > 0 ? (priceDiff / Number(recentF[0].open)) * 100 : 0;

  let fDeltaSum = 0;
  let sDeltaSum = 0;
  let fVolSum = 0;
  let sVolSum = 0;
  for (let i = 0; i < recentF.length; i++) {
    const fk = recentF[i];
    fVolSum += Number(fk.quote_volume || 0);
    fDeltaSum += recentS[i].futures_delta;
    const sk = spotMap.get(Number(fk.open_time));
    if (sk) {
      sVolSum += Number(sk.quote_volume || 0);
      sDeltaSum += recentS[i].spot_delta;
    }
  }

  const futImb = fVolSum > 0 ? fDeltaSum / fVolSum : 0;
  const spotImb = sVolSum > 0 ? sDeltaSum / sVolSum : 0;

  // 显著失衡门槛：净买卖差额至少占窗口总成交额 3.5% 以上才视为有效主力倾向
  const SIG_IMB = 0.035;
  let divergenceType: DualCvdAnalysisResult['divergence_type'] = 'NEUTRAL';

  if (spotImb >= SIG_IMB && (futImb <= -0.015 || priceChgPct <= -0.35)) {
    divergenceType = 'BULLISH_SPOT_ACCUMULATION';
  } else if (spotImb <= -SIG_IMB && (futImb >= 0.015 || priceChgPct >= 0.35)) {
    divergenceType = 'BEARISH_PERP_BAIT';
  } else if (spotImb >= 0.025 && futImb >= 0.025) {
    divergenceType = 'SYNERGY_BULL_FLOW';
  } else if (spotImb <= -0.025 && futImb <= -0.025) {
    divergenceType = 'SYNERGY_BEAR_FLOW';
  }

  // Z-Score 被动吸收检测（仅检查已闭合 K 线避免盘中闪烁）
  let absorptionType: DualCvdAnalysisResult['absorption_type'] = 'NONE';
  const closedEndIdx =
    futuresKlines.length >= 4 && futuresKlines[futuresKlines.length - 1].is_closed === false
      ? futuresKlines.length - 1
      : futuresKlines.length;

  if (closedEndIdx >= 20 && atr > 0) {
    const tail = perpDeltas.slice(Math.max(0, closedEndIdx - 30), closedEndIdx);
    const meanD = tail.reduce((a, b) => a + b, 0) / tail.length;
    const variance = tail.reduce((acc, d) => acc + Math.pow(d - meanD, 2), 0) / tail.length;
    const stdD = Math.sqrt(variance) || 1.0;
    const liveClose = Number(futuresKlines[futuresKlines.length - 1].close);

    const startIdx = Math.max(0, closedEndIdx - 2);
    for (let i = startIdx; i < closedEndIdx; i++) {
      const bar = futuresKlines[i];
      const zScore = (perpDeltas[i] - meanD) / stdD;
      const openP = Number(bar.open);
      const closeP = Number(bar.close);
      const body = Math.abs(closeP - openP);
      const lowerWick = Math.min(openP, closeP) - Number(bar.low);
      const upperWick = Number(bar.high) - Math.max(openP, closeP);

      if (
        zScore <= -1.85 &&
        (body <= atr * 0.35 || lowerWick >= body * 1.25) &&
        liveClose >= Number(bar.low)
      ) {
        absorptionType = 'BULLISH_ABSORPTION';
      } else if (
        zScore >= 1.85 &&
        (body <= atr * 0.35 || upperWick >= body * 1.25) &&
        liveClose <= Number(bar.high)
      ) {
        absorptionType = 'BEARISH_ABSORPTION';
      }
    }
  }

  // 严格右侧无重绘 SFP 检测：仅检验已闭合确认 K 线，且当前实时价格仍守住前低之上 / 前高之下
  let sfpSignal: DualCvdAnalysisResult['sfp_signal'] = 'NONE';
  if (closedEndIdx >= 18) {
    const priorSlice = futuresKlines.slice(closedEndIdx - 18, closedEndIdx - 2);
    const swingLow = Math.min(...priorSlice.map((k) => Number(k.low)));
    const swingHigh = Math.max(...priorSlice.map((k) => Number(k.high)));
    const confirmedBars = futuresKlines.slice(closedEndIdx - 2, closedEndIdx);
    const livePrice = Number(futuresKlines[futuresKlines.length - 1].close);

    for (const bar of confirmedBars) {
      const lowP = Number(bar.low);
      const highP = Number(bar.high);
      const closeP = Number(bar.close);
      const minSweepDepth = atr * 0.08;
      if (lowP < swingLow - minSweepDepth && closeP > swingLow && livePrice > swingLow) {
        sfpSignal = 'BULLISH_SFP_SWEEP';
      } else if (highP > swingHigh + minSweepDepth && closeP < swingHigh && livePrice < swingHigh) {
        sfpSignal = 'BEARISH_SFP_SWEEP';
      }
    }
  }

  const summaryParts: string[] = [];
  if (divergenceType === 'BULLISH_SPOT_ACCUMULATION') {
    summaryParts.push(
      `🔴 现货逆势吸筹背离 (现货净买占比 +${(spotImb * 100).toFixed(1)}%)`
    );
  } else if (divergenceType === 'BEARISH_PERP_BAIT') {
    summaryParts.push(
      `🟢 合约拉盘但现货逢高派发 (现货净卖 ${(spotImb * 100).toFixed(1)}%)`
    );
  } else if (divergenceType === 'SYNERGY_BULL_FLOW') {
    summaryParts.push(
      `🔴 现货与合约双市场共振净流入 (合约 +${(futImb * 100).toFixed(1)}% / 现货 +${(spotImb * 100).toFixed(1)}%)`
    );
  } else if (divergenceType === 'SYNERGY_BEAR_FLOW') {
    summaryParts.push(
      `🟢 现货与合约双市场共振净流出砸盘 (合约 ${(futImb * 100).toFixed(1)}% / 现货 ${(spotImb * 100).toFixed(1)}%)`
    );
  } else {
    summaryParts.push(
      `⚖️ 现货(${(spotImb * 100).toFixed(1)}%)与合约(${(futImb * 100).toFixed(1)}%)资金流处于均衡博弈`
    );
  }

  if (absorptionType === 'BULLISH_ABSORPTION') {
    summaryParts.push('🛡️ 底部天量抛盘被限价买单吸收');
  } else if (absorptionType === 'BEARISH_ABSORPTION') {
    summaryParts.push('⚔️ 顶部主动买盘遭限价空头压制');
  }

  if (sfpSignal === 'BULLISH_SFP_SWEEP') {
    summaryParts.push('⚡ 已收盘确认刺穿前低收回 (看涨SFP)');
  } else if (sfpSignal === 'BEARISH_SFP_SWEEP') {
    summaryParts.push('⚡ 已收盘确认刺穿前高跌回 (看跌SFP)');
  }

  return {
    series,
    divergence_type: divergenceType,
    absorption_type: absorptionType,
    spot_net_delta: roundNum(sDeltaSum, 2),
    futures_net_delta: roundNum(fDeltaSum, 2),
    spot_imbalance_ratio: roundNum(spotImb, 4),
    futures_imbalance_ratio: roundNum(futImb, 4),
    atr: roundNum(atr, 6),
    sfp_signal: sfpSignal,
    summary_text: summaryParts.join('；'),
  };
}
