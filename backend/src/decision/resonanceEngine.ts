/**
 * 长短线多周期趋势对齐 + 门控四维 100 分制量化共振买卖决策引擎 (v2.1)
 * 核心升级：
 * 1. 融入拍卖市场理论 (AMT) 破位/突破转换法则：有效跌破 VAL 且均线空头向下时，严禁逆势抄底接飞刀，反抽 VAL 转为顺势做空阵地；
 * 2. 活跃战区 (±2.2 ATR) 局部多空建仓失衡 + OI 增减象限 + Hyperliquid 巨鲸双向奖惩（对抗巨鲸重仓方向自动扣分）；
 * 3. 硬性右侧门控机制：必须具备显著多空分差 (>=12分) 且满足趋势顺向或右侧止跌/承接扳机，否则强制降级为 WAIT 观望；
 * 4. 结构感知止盈止损：结合真实 POC/VAH/VAL 阻力支撑与合理盈亏比过滤，杜绝脱离波动率的虚高目标位与重复信号刷屏。
 */
import crypto from 'node:crypto';
import { configManager } from '../config/configManager.js';
import { marketRepo } from '../storage/repositories.js';
import type {
  AlgoFootprintState,
  DimensionBreakdown,
  DualCvdAnalysisResult,
  HorizonType,
  HorizonVerdict,
  MicrostructureSnapshot,
  PositionProfileData,
  TradingSignalRecord,
  TrendStructureSnapshot,
  WhalePositionRecord,
} from '../types/domain.js';

function roundPriceLike(val: number, refPrice: number): number {
  if (refPrice >= 0.01) return Number(val.toFixed(2));
  return Number(val.toFixed(6));
}

function formatPriceFixed(val: number, refPrice: number): string {
  if (!Number.isFinite(val)) return '--';
  return refPrice >= 0.01 ? val.toFixed(2) : val.toFixed(6);
}

export interface DerivativesContext {
  oiChangePct: number;
  fundingRate: number;
}

type SignalListener = (signal: TradingSignalRecord) => void;

export class ResonanceDecisionEngine {
  private lastEmittedMap = new Map<
    string,
    { timeMs: number; price: number; direction: 'LONG' | 'SHORT'; grade: 'A' | 'B' }
  >();
  private listeners: SignalListener[] = [];

  public registerListener(cb: SignalListener): void {
    this.listeners.push(cb);
  }

  public evaluateHorizon(
    symbol: string,
    horizon: HorizonType,
    currentPrice: number,
    profileData: PositionProfileData,
    flowData: DualCvdAnalysisResult,
    microData: MicrostructureSnapshot,
    algoState: AlgoFootprintState,
    whales: WhalePositionRecord[],
    trend: TrendStructureSnapshot,
    htfTrend?: TrendStructureSnapshot,
    derivCtx: DerivativesContext = { oiChangePct: 0, fundingRate: 0 },
    autoPersistSignal = false
  ): HorizonVerdict {
    const sym = symbol.toUpperCase();
    if (currentPrice <= 0 || !Number.isFinite(currentPrice)) {
      return this.emptyVerdict(sym, horizon);
    }

    const decCfg = configManager.getConfig().decision;
    const gradeAMin = Number(decCfg.grade_a_threshold || 80);
    const gradeBMin = Number(decCfg.grade_b_threshold || 66);
    const cooldownSec = Math.max(300, Number(decCfg.cooldown_seconds || 600));

    const valP = Number(profileData.val_price || currentPrice * 0.985);
    const vahP = Number(profileData.vah_price || currentPrice * 1.015);
    const pocP = Number(profileData.poc_price || currentPrice);
    const domLongP = Number(profileData.dominant_long_zone || valP);
    const domShortP = Number(profileData.dominant_short_zone || vahP);

    const rawAtr = Number(flowData.atr || 0);
    const fallbackPct = horizon === 'LONG_TERM' ? 0.015 : 0.0045;
    const atr = Math.max(rawAtr, currentPrice * fallbackPct);
    const vaSpan = Math.max(vahP - valP, atr * 1.5);

    const [longScore, longBd] = this.scoreDirection({
      direction: 'LONG',
      horizon,
      price: currentPrice,
      atr,
      valP,
      vahP,
      pocP,
      vaSpan,
      profileData,
      flowData,
      microData,
      algoState,
      whales,
      trend,
      htfTrend,
      derivCtx,
    });

    const [shortScore, shortBd] = this.scoreDirection({
      direction: 'SHORT',
      horizon,
      price: currentPrice,
      atr,
      valP,
      vahP,
      pocP,
      vaSpan,
      profileData,
      flowData,
      microData,
      algoState,
      whales,
      trend,
      htfTrend,
      derivCtx,
    });

    const chosenDir: 'LONG' | 'SHORT' = longScore >= shortScore ? 'LONG' : 'SHORT';
    const chosenScore = longScore >= shortScore ? longScore : shortScore;
    const chosenBd = longScore >= shortScore ? longBd : shortBd;
    const scoreGap = Math.abs(longScore - shortScore);

    // 结构感知的入场价格带、ATR 防守止损位及结构止盈目标位
    const stopMult = Number(
      horizon === 'LONG_TERM'
        ? decCfg.long_stop_atr_mult || 1.6
        : decCfg.short_stop_atr_mult || 1.25
    );

    let entryLow: number;
    let entryHigh: number;
    let stopLoss: number;
    let tp1: number;
    let tp2: number;

    if (chosenDir === 'LONG') {
      if (trend.regime === 'BULL_TREND' && currentPrice > vahP) {
        // 顺势突破回踩做多
        const pbAnchor = Math.max(vahP, currentPrice - 0.35 * atr);
        entryLow = roundPriceLike(pbAnchor - 0.15 * atr, currentPrice);
        entryHigh = roundPriceLike(Math.min(currentPrice, pbAnchor + 0.15 * atr), currentPrice);
        stopLoss = roundPriceLike(Math.min(entryLow, vahP) - 1.15 * atr, currentPrice);
      } else {
        // 支撑带回踩低吸做多
        const supAnchor = Math.min(
          currentPrice,
          Math.abs(currentPrice - domLongP) <= 1.8 * atr ? domLongP : Math.max(valP, currentPrice - 0.5 * atr)
        );
        entryLow = roundPriceLike(supAnchor - 0.18 * atr, currentPrice);
        entryHigh = roundPriceLike(Math.min(currentPrice * 1.0008, supAnchor + 0.18 * atr), currentPrice);
        stopLoss = roundPriceLike(
          Math.min(entryLow, trend.recent_swing_low > entryLow - 2 * atr ? trend.recent_swing_low : entryLow) -
            stopMult * atr,
          currentPrice
        );
      }
      const midEntry = (entryLow + entryHigh) / 2.0;
      const risk = Math.max(currentPrice * 0.0025, midEntry - stopLoss);
      const structTp1 = pocP > entryHigh + 0.8 * risk ? pocP : midEntry + 1.55 * risk;
      const structTp2 =
        vahP > structTp1 + 0.6 * risk
          ? Math.min(vahP, midEntry + 3.0 * risk)
          : midEntry + 2.5 * risk;
      tp1 = roundPriceLike(structTp1, currentPrice);
      tp2 = roundPriceLike(structTp2, currentPrice);
    } else {
      if (trend.regime === 'BEAR_TREND' && currentPrice < valP) {
        // 破位下行反抽阻力顺势做空
        const resAnchor = Math.min(valP, currentPrice + 0.35 * atr);
        entryLow = roundPriceLike(Math.max(currentPrice, resAnchor - 0.15 * atr), currentPrice);
        entryHigh = roundPriceLike(resAnchor + 0.15 * atr, currentPrice);
        stopLoss = roundPriceLike(Math.max(entryHigh, valP) + 1.15 * atr, currentPrice);
      } else {
        // 阻力带逢高布防做空
        const resAnchor = Math.max(
          currentPrice,
          Math.abs(domShortP - currentPrice) <= 1.8 * atr ? domShortP : Math.min(vahP, currentPrice + 0.5 * atr)
        );
        entryLow = roundPriceLike(Math.max(currentPrice * 0.9992, resAnchor - 0.18 * atr), currentPrice);
        entryHigh = roundPriceLike(resAnchor + 0.18 * atr, currentPrice);
        stopLoss = roundPriceLike(
          Math.max(entryHigh, trend.recent_swing_high < entryHigh + 2 * atr ? trend.recent_swing_high : entryHigh) +
            stopMult * atr,
          currentPrice
        );
      }
      const midEntry = (entryLow + entryHigh) / 2.0;
      const risk = Math.max(currentPrice * 0.0025, stopLoss - midEntry);
      const structTp1 = pocP < entryLow - 0.8 * risk ? pocP : midEntry - 1.55 * risk;
      const structTp2 =
        valP < structTp1 - 0.6 * risk
          ? Math.max(valP, midEntry - 3.0 * risk)
          : midEntry - 2.5 * risk;
      tp1 = roundPriceLike(structTp1, currentPrice);
      tp2 = roundPriceLike(structTp2, currentPrice);
    }

    const midEntry = (entryLow + entryHigh) / 2.0;
    const riskAbs = Math.max(currentPrice * 0.0025, Math.abs(midEntry - stopLoss));
    const rewardAbs = Math.abs(tp2 - midEntry);
    const rrRatio = Number(Math.max(1.0, rewardAbs / riskAbs).toFixed(2));

    // 硬性量化门控检验（v2.2 严防追涨杀跌加强版）：
    // 1. 多空得分净优势必须 >= 12 分；
    // 2. 严禁追高做多与杀跌追空：做多时 RSI 不得超过 60 且现价不得高于 EMA20 + 0.65 ATR；做空时 RSI 不得低于 40 且现价不得低于 EMA20 - 0.65 ATR；
    // 3. 现价必须已进入或贴近建议建仓区 (±0.35 ATR 以内)，未回踩/未反抽到位一律保持 WAIT 观望；
    // 4. 必须具备右侧确认扳机 (trigger_score >= 13)，且盈亏比 >= 1.5R。
    const isOverextendedChasing =
      chosenDir === 'LONG'
        ? trend.rsi14 > 60 || currentPrice > trend.ema20 + 0.65 * atr
        : trend.rsi14 < 40 || currentPrice < trend.ema20 - 0.65 * atr;

    const inStrikeZone =
      chosenDir === 'LONG'
        ? currentPrice <= entryHigh + 0.35 * atr
        : currentPrice >= entryLow - 0.35 * atr;

    const isFightingStrongTrend =
      (chosenDir === 'LONG' && trend.regime === 'BEAR_TREND') ||
      (chosenDir === 'SHORT' && trend.regime === 'BULL_TREND');

    const hasRightSideConfirmation = isFightingStrongTrend
      ? chosenBd.trigger_score >= 16 && chosenBd.flow_cvd_score >= 16
      : chosenBd.trigger_score >= 13;

    const gatePassed =
      scoreGap >= 12 &&
      !isOverextendedChasing &&
      inStrikeZone &&
      hasRightSideConfirmation &&
      rrRatio >= 1.5;

    let grade: HorizonVerdict['grade'] = 'WAIT';
    let actionLabel = '⚖️ 多空博弈均衡 · 建议观望';

    if (gatePassed && chosenScore >= gradeAMin) {
      grade = 'A';
      actionLabel =
        chosenDir === 'LONG' ? '⭐ A级强共振 · 回踩企稳做多' : '⭐ A级强共振 · 反抽受阻做空';
    } else if (gatePassed && chosenScore >= gradeBMin) {
      grade = 'B';
      actionLabel =
        chosenDir === 'LONG' ? '📌 B级共振 · 低位企稳做多' : '📌 B级共振 · 高位受阻做空';
    } else if (chosenScore >= gradeBMin && (isOverextendedChasing || !inStrikeZone)) {
      grade = 'WAIT';
      actionLabel =
        chosenDir === 'LONG'
          ? '⏳ 严禁高位追多 · 等回踩建仓带'
          : '⏳ 严禁低位追空 · 等反抽布防带';
    } else if (chosenScore >= gradeBMin && !hasRightSideConfirmation) {
      grade = 'WAIT';
      actionLabel =
        chosenDir === 'LONG'
          ? '⏳ 支撑关注区 · 等待止跌K线确认'
          : '⏳ 阻力关注区 · 等待滞涨受阻确认';
    } else if (scoreGap < 12) {
      grade = 'WAIT';
      actionLabel = '⚖️ 多空分差不足 · 观望等待方向';
    } else {
      grade = 'WAIT';
      actionLabel =
        chosenDir === 'LONG' ? '👀 偏多观察 · 未达开仓阈值' : '👀 偏空观察 · 未达开仓阈值';
    }

    const horizonCn = horizon === 'LONG_TERM' ? '7天波段' : '日内短线';
    const dirCn = chosenDir === 'LONG' ? '做多' : '做空';
    const eLowStr = formatPriceFixed(entryLow, currentPrice);
    const eHighStr = formatPriceFixed(entryHigh, currentPrice);
    const slStr = formatPriceFixed(stopLoss, currentPrice);
    const tp1Str = formatPriceFixed(tp1, currentPrice);
    const tp2Str = formatPriceFixed(tp2, currentPrice);
    const summary =
      grade === 'WAIT'
        ? `[${horizonCn}·${trend.summary_label}] 多空比 ${longScore}:${shortScore}，当前观望为主；若回踩/反抽 ${eLowStr}~${eHighStr} 出现右侧确认可关注${dirCn}。`
        : `[${horizonCn}·${trend.summary_label}] 共振得分 ${chosenScore}/100 (净胜 ${scoreGap}分)，建议${dirCn}；建仓带 ${eLowStr}~${eHighStr}，止损 ${slStr}，目标 ${tp1Str}/${tp2Str} (${rrRatio.toFixed(2)}R)。`;

    // 仅在后台巡检允许持久化时写入：支持跨重启状态恢复，并拉大同方向同波段去重间距，严控无效重复信号刷屏
    if (autoPersistSignal && (grade === 'A' || grade === 'B')) {
      const nowMs = Date.now();
      const cdKey = `${sym}:${horizon}`;
      let prev = this.lastEmittedMap.get(cdKey);

      // 服务重启后首次评估时从数据库恢复最近一条信号记忆，防止重启瞬间重复打点
      if (!prev) {
        const latestDbSig = marketRepo.getSignals({ symbol: sym, horizon, limit: 1 })[0];
        if (latestDbSig) {
          prev = {
            timeMs: latestDbSig.created_at,
            price: latestDbSig.trigger_price,
            direction: latestDbSig.direction,
            grade: latestDbSig.grade,
          };
          this.lastEmittedMap.set(cdKey, prev);
        }
      }

      const minCooldownMs =
        horizon === 'LONG_TERM'
          ? Math.max(3600_000, cooldownSec * 1000)
          : Math.max(1800_000, cooldownSec * 1000);
      const sameDirWindowMs = horizon === 'LONG_TERM' ? 12 * 3600_000 : 3 * 3600_000;
      const minAtrMove = horizon === 'LONG_TERM' ? 1.5 : 1.35;

      const cooldownOk = !prev || nowMs - prev.timeMs >= minCooldownMs;
      const upgradedToA = Boolean(prev && prev.grade === 'B' && grade === 'A');
      const distinctMoveOk =
        !prev ||
        prev.direction !== chosenDir ||
        upgradedToA ||
        nowMs - prev.timeMs >= sameDirWindowMs ||
        Math.abs(currentPrice - prev.price) >= atr * minAtrMove;

      if (cooldownOk && distinctMoveOk) {
        this.lastEmittedMap.set(cdKey, {
          timeMs: nowMs,
          price: currentPrice,
          direction: chosenDir,
          grade,
        });

        const sigRecord: TradingSignalRecord = {
          id: `sig_${sym}_${horizon[0]}_${nowMs}_${crypto.randomUUID().slice(0, 6)}`,
          symbol: sym,
          horizon,
          grade,
          direction: chosenDir,
          total_score: chosenScore,
          trigger_price: roundPriceLike(currentPrice, currentPrice),
          entry_low: entryLow,
          entry_high: entryHigh,
          stop_loss: stopLoss,
          take_profit_1: tp1,
          take_profit_2: tp2,
          risk_reward: rrRatio,
          summary,
          breakdown: chosenBd,
          created_at: nowMs,
        };
        marketRepo.insertSignal(sigRecord);
        for (const listener of this.listeners) {
          try {
            listener(sigRecord);
          } catch {
            // ignore
          }
        }
      }
    }

    return {
      symbol: sym,
      horizon,
      grade,
      direction: chosenDir,
      action_label: actionLabel,
      trend_label: trend.summary_label,
      total_score: chosenScore,
      long_score: longScore,
      short_score: shortScore,
      current_price: roundPriceLike(currentPrice, currentPrice),
      entry_low: entryLow,
      entry_high: entryHigh,
      stop_loss: stopLoss,
      take_profit_1: tp1,
      take_profit_2: tp2,
      risk_reward: rrRatio,
      atr: roundPriceLike(atr, currentPrice),
      poc_price: pocP,
      val_price: valP,
      vah_price: vahP,
      summary,
      breakdown: chosenBd,
    };
  }

  private scoreDirection(params: {
    direction: 'LONG' | 'SHORT';
    horizon: HorizonType;
    price: number;
    atr: number;
    valP: number;
    vahP: number;
    pocP: number;
    vaSpan: number;
    profileData: PositionProfileData;
    flowData: DualCvdAnalysisResult;
    microData: MicrostructureSnapshot;
    algoState: AlgoFootprintState;
    whales: WhalePositionRecord[];
    trend: TrendStructureSnapshot;
    htfTrend?: TrendStructureSnapshot;
    derivCtx: DerivativesContext;
  }): [number, DimensionBreakdown] {
    const {
      direction,
      horizon,
      price,
      atr,
      valP,
      vahP,
      pocP,
      vaSpan,
      profileData,
      flowData,
      microData,
      algoState,
      whales,
      trend,
      htfTrend,
      derivCtx,
    } = params;

    const isLong = direction === 'LONG';
    const posInVa = (price - valP) / Math.max(1e-9, vaSpan);
    const brokenBelowVal = price < valP - 0.12 * atr;
    const brokenAboveVah = price > vahP + 0.12 * atr;

    // ==================== 维度 1：趋势结构 × 价值区阵地分 (0 ~ 25) ====================
    let locScore = 11;
    let locReason = '';
    const valStr = formatPriceFixed(valP, price);
    const vahStr = formatPriceFixed(vahP, price);
    const pocStr = formatPriceFixed(pocP, price);

    if (isLong) {
      if (trend.regime === 'BULL_TREND') {
        if (trend.rsi14 > 74) {
          locScore = 11;
          locReason = `多头趋势但 RSI(${trend.rsi14}) 短线超买，追涨性价比下降`;
        } else if (brokenAboveVah) {
          locScore = 21;
          locReason = `均线多头排列且有效站上 VAH (${vahStr})，回踩上轨顺势看多`;
        } else if (posInVa <= 0.55) {
          locScore = 24;
          locReason = `多头上升趋势回踩筹码支撑区 (${valStr}~${pocStr})，顺势低吸良机`;
        } else {
          locScore = 17;
          locReason = `处于多头均线推进通道 (EMA20 斜率 +${trend.ema20_slope_pct}%)`;
        }
      } else if (trend.regime === 'BEAR_TREND') {
        if (brokenBelowVal) {
          if (
            trend.rsi14 <= 28 &&
            (trend.last_closed_bull_confirm || flowData.sfp_signal === 'BULLISH_SFP_SWEEP')
          ) {
            locScore = 16;
            locReason = `空头破位超卖 (RSI ${trend.rsi14}) 后收出右侧止跌信号，博弈短反抽`;
          } else {
            locScore = 4;
            locReason = `现价已跌破 VAL (${valStr}) 且均线空头向下，严禁盲目逆势接飞刀`;
          }
        } else {
          locScore = 7;
          locReason = `处于空头下行趋势 (EMA20<EMA55)，逆势做多位置风险较高`;
        }
      } else {
        // RANGE_CHOP 箱体震荡（要求右侧确认才给满支撑/阻力高分，杜绝阴跌途中触及 VAL 即盲目判多）
        const bullStabilized =
          trend.last_closed_bull_confirm ||
          flowData.sfp_signal === 'BULLISH_SFP_SWEEP' ||
          price >= trend.ema20;
        if (posInVa >= -0.08 && posInVa <= 0.22) {
          locScore = bullStabilized ? 22 : 13;
          locReason = bullStabilized
            ? `箱体震荡回踩下轨 VAL (${valStr}) 且出现企稳信号`
            : `下探箱体下轨 VAL (${valStr}) 承压中，等待止跌阳线确认`;
        } else if (posInVa < -0.08) {
          locScore = trend.last_closed_bull_confirm ? 19 : 8;
          locReason = trend.last_closed_bull_confirm
            ? `刺穿 VAL (${valStr}) 后已收阳线企稳，假跌破回归概率高`
            : `跌出 VAL (${valStr}) 下方尚未收出止跌确认K线`;
        } else if (posInVa <= 0.45) {
          locScore = bullStabilized ? 16 : 12;
          locReason = `位于筹码核心 POC (${pocStr}) 下方折价带`;
        } else if (posInVa <= 0.72) {
          locScore = 10;
          locReason = `处于箱体中部均衡争夺带`;
        } else {
          locScore = 5;
          locReason = `逼近箱体上轨 VAH (${vahStr}) 压制带，不宜追多`;
        }
      }
    } else {
      // SHORT 方向评估
      if (trend.regime === 'BEAR_TREND') {
        if (trend.rsi14 < 26) {
          locScore = 11;
          locReason = `空头趋势但 RSI(${trend.rsi14}) 深度超卖，防范空头回补反抽，宜等反弹`;
        } else if (brokenBelowVal) {
          locScore = 21;
          locReason = `有效跌破价值区下轨 VAL (${valStr}) 形成空头破位，反抽阻力顺势看空`;
        } else if (posInVa >= 0.42) {
          locScore = 24;
          locReason = `空头下行趋势反抽 POC/VAH (${pocStr}~${vahStr}) 压制带，顺势高空优选位`;
        } else {
          locScore = 17;
          locReason = `处于空头均线压制通道 (EMA20 斜率 ${trend.ema20_slope_pct}%)`;
        }
      } else if (trend.regime === 'BULL_TREND') {
        if (brokenAboveVah) {
          if (
            trend.rsi14 >= 72 &&
            (trend.last_closed_bear_confirm || flowData.sfp_signal === 'BEARISH_SFP_SWEEP')
          ) {
            locScore = 16;
            locReason = `突破 VAH 后严重超买 (RSI ${trend.rsi14}) 且出现滞涨反转K线`;
          } else {
            locScore = 4;
            locReason = `强势站上 VAH (${vahStr}) 处于多头趋势推进，严禁逆势摸顶做空`;
          }
        } else {
          locScore = 7;
          locReason = `均线呈多头排列上行，逆势做空胜率偏低`;
        }
      } else {
        // RANGE_CHOP 箱体震荡（要求滞涨受阻确认才给满高空分，杜绝强反弹途中触及 VAH 即盲目摸顶）
        const bearRejected =
          trend.last_closed_bear_confirm ||
          flowData.sfp_signal === 'BEARISH_SFP_SWEEP' ||
          price <= trend.ema20;
        if (posInVa >= 0.78 && posInVa <= 1.08) {
          locScore = bearRejected ? 22 : 13;
          locReason = bearRejected
            ? `箱体震荡触及上轨 VAH (${vahStr}) 且出现受阻信号`
            : `上攻箱体上轨 VAH (${vahStr}) 测试中，等待滞涨阴线确认`;
        } else if (posInVa > 1.08) {
          locScore = trend.last_closed_bear_confirm ? 19 : 8;
          locReason = trend.last_closed_bear_confirm
            ? `刺穿 VAH (${vahStr}) 后收出受阻阴线，假突破回落概率高`
            : `突破 VAH (${vahStr}) 上方尚未出现受阻回落确认`;
        } else if (posInVa >= 0.55) {
          locScore = bearRejected ? 16 : 12;
          locReason = `位于筹码核心 POC (${pocStr}) 上方溢价区`;
        } else if (posInVa >= 0.28) {
          locScore = 10;
          locReason = `处于箱体中轴多空拉锯区`;
        } else {
          locScore = 5;
          locReason = `深入下方支撑轨 VAL (${valStr}) 附近，低位追空易遭反抽`;
        }
      }
    }

    // 短线维度叠加 1H 大周期顺逆势校准
    if (horizon === 'SHORT_TERM' && htfTrend) {
      if (isLong && htfTrend.regime === 'BULL_TREND') {
        locScore += 3;
        locReason += '（1H大周期顺势多头加持）';
      } else if (!isLong && htfTrend.regime === 'BEAR_TREND') {
        locScore += 3;
        locReason += '（1H大周期顺势空头加持）';
      } else if (isLong && htfTrend.regime === 'BEAR_TREND') {
        locScore -= 4;
        locReason += '（逆1H空头主趋势降权）';
      } else if (!isLong && htfTrend.regime === 'BULL_TREND') {
        locScore -= 4;
        locReason += '（逆1H多头主趋势降权）';
      }
    }
    locScore = Math.min(25, Math.max(3, locScore));

    // ==================== 维度 2：活跃区筹码归因 × OI × 链上巨鲸双向印证 (0 ~ 25) ====================
    let posScore = 12;
    const reasons2: string[] = [];

    // 统计现价 ±2.2 ATR 活跃交战区内的真实多空建仓对比（替代被全周期均值稀释的静态百分比）
    const zoneRadius = Math.max(atr * 2.2, price * 0.012);
    const activeLevels = (profileData.levels || []).filter(
      (lv) => Math.abs(lv.price - price) <= zoneRadius
    );
    const localLongUsd = activeLevels.reduce((acc, lv) => acc + lv.long_usd, 0);
    const localShortUsd = activeLevels.reduce((acc, lv) => acc + lv.short_usd, 0);

    if (localLongUsd + localShortUsd > 0) {
      if (localLongUsd >= localShortUsd * 1.14) {
        posScore += isLong ? 5 : -3;
        if (isLong) {
          reasons2.push(
            `现价活跃区多单沉淀占优(${((localLongUsd / (localLongUsd + localShortUsd)) * 100).toFixed(0)}%)`
          );
        }
      } else if (localShortUsd >= localLongUsd * 1.14) {
        posScore += !isLong ? 5 : -3;
        if (!isLong) {
          reasons2.push(
            `现价活跃区空单压制占优(${((localShortUsd / (localLongUsd + localShortUsd)) * 100).toFixed(0)}%)`
          );
        }
      }
    }

    // OI 增减与趋势配合 + 极端费率拥挤度排雷
    if (derivCtx.oiChangePct >= 0.15) {
      if (trend.ema20_slope_pct > 0.02) {
        posScore += isLong ? 3 : -2;
        if (isLong) reasons2.push(`合约增仓上行(ΔOI +${derivCtx.oiChangePct.toFixed(2)}%)`);
      } else if (trend.ema20_slope_pct < -0.02) {
        posScore += !isLong ? 3 : -2;
        if (!isLong) reasons2.push(`合约增仓下杀(ΔOI +${derivCtx.oiChangePct.toFixed(2)}%)`);
      }
    }
    if (isLong && derivCtx.fundingRate > 0.00035) {
      posScore -= 3;
      reasons2.push('资金费率偏高警惕多头拥挤');
    } else if (!isLong && derivCtx.fundingRate < -0.00025) {
      posScore -= 3;
      reasons2.push('负费率偏深警惕空头回补逼空');
    }

    // 链上实名巨鲸双向奖惩（顺巨鲸加分，逆巨鲸重仓扣分！）
    const whaleLongUsd = whales
      .filter((w) => w.side === 'LONG')
      .reduce((acc, w) => acc + Number(w.position_usd || 0), 0);
    const whaleShortUsd = whales
      .filter((w) => w.side === 'SHORT')
      .reduce((acc, w) => acc + Number(w.position_usd || 0), 0);
    const whaleTot = whaleLongUsd + whaleShortUsd;

    if (whaleTot >= 300_000) {
      if (whaleLongUsd >= whaleShortUsd * 1.35) {
        if (isLong) {
          posScore += 7;
          reasons2.push(
            `链上巨鲸重仓净偏多($${(whaleLongUsd / 1e6).toFixed(1)}M 多 vs $${(whaleShortUsd / 1e6).toFixed(1)}M 空)`
          );
        } else {
          posScore -= 5;
          reasons2.push(
            `逆向对抗链上巨鲸净多头重仓($${(whaleLongUsd / 1e6).toFixed(1)}M 多)`
          );
        }
      } else if (whaleShortUsd >= whaleLongUsd * 1.35) {
        if (!isLong) {
          posScore += 7;
          reasons2.push(
            `链上巨鲸重仓净偏空($${(whaleShortUsd / 1e6).toFixed(1)}M 空 vs $${(whaleLongUsd / 1e6).toFixed(1)}M 多)`
          );
        } else {
          posScore -= 5;
          reasons2.push(
            `逆向对抗链上巨鲸净空头重仓($${(whaleShortUsd / 1e6).toFixed(1)}M 空)`
          );
        }
      }
    }

    posScore = Math.min(25, Math.max(3, posScore));
    const posReason = reasons2.length ? reasons2.join('；') : '近期多空主力筹码处于均衡换手态';

    // ==================== 维度 3：归一化双 CVD 资金流与被动吸收分 (0 ~ 25) ====================
    let flowScore = 12;
    const reasons3: string[] = [];
    const spotImb = Number(flowData.spot_imbalance_ratio ?? 0);
    const futImb = Number(flowData.futures_imbalance_ratio ?? 0);

    if (flowData.divergence_type === 'SYNERGY_BULL_FLOW') {
      flowScore += isLong ? 9 : -5;
      reasons3.push(
        isLong
          ? `现货(+${(spotImb * 100).toFixed(1)}%)与合约(+${(futImb * 100).toFixed(1)}%)双市场共振主动净买`
          : '现货与合约双市场正处于主动买盘共振'
      );
    } else if (flowData.divergence_type === 'SYNERGY_BEAR_FLOW') {
      flowScore += !isLong ? 9 : -5;
      reasons3.push(
        !isLong
          ? `现货(${(spotImb * 100).toFixed(1)}%)与合约(${(futImb * 100).toFixed(1)}%)双市场共振主动净卖`
          : '现货与合约双市场正遭遇主动抛盘共振'
      );
    } else if (flowData.divergence_type === 'BULLISH_SPOT_ACCUMULATION') {
      flowScore += isLong ? 8 : -4;
      reasons3.push(
        isLong
          ? `现货逆势显著净买入(+${(spotImb * 100).toFixed(1)}%)吸筹看涨背离`
          : '下方存在现货逆势主动吸筹承接'
      );
    } else if (flowData.divergence_type === 'BEARISH_PERP_BAIT') {
      flowScore += !isLong ? 8 : -4;
      reasons3.push(
        !isLong
          ? `合约拉升但现货显著派发(${(spotImb * 100).toFixed(1)}%)诱多看跌背离`
          : '警惕合约单边拉盘而现货趁机净卖出派发'
      );
    } else {
      if (spotImb >= 0.015) {
        flowScore += isLong ? 3 : -2;
        if (isLong) reasons3.push(`现货流温和偏多(+${(spotImb * 100).toFixed(1)}%)`);
      } else if (spotImb <= -0.015) {
        flowScore += !isLong ? 3 : -2;
        if (!isLong) reasons3.push(`现货流温和偏空(${(spotImb * 100).toFixed(1)}%)`);
      }
    }

    if (flowData.absorption_type === 'BULLISH_ABSORPTION') {
      flowScore += isLong ? 5 : -3;
      if (isLong) reasons3.push('底部巨量主动卖盘被限价大单完全吸收');
    } else if (flowData.absorption_type === 'BEARISH_ABSORPTION') {
      flowScore += !isLong ? 5 : -3;
      if (!isLong) reasons3.push('顶部冲高买盘被限价空头强力压制');
    }

    flowScore = Math.min(25, Math.max(3, flowScore));
    const flowReason = reasons3.length ? reasons3.join('；') : '现货与合约主动买卖差额处于常态均衡范围';

    // ==================== 维度 4：右侧 K 线确认 × SFP × 近端真墙/OBI/TWAP 扳机分 (0 ~ 25) ====================
    let trigScore = 8;
    const reasons4: string[] = [];
    const obi = Number(microData.obi_top20 || 0);
    const vampBps = Number(microData.vamp_bias_bps || 0);
    const walls = microData.active_walls || [];

    // 仅统计距离现价 1.5 ATR 以内的近端有效真墙（剔除远处不构成即时支撑/阻力的挂单）
    const nearBidWalls = walls.filter(
      (w) =>
        w.side === 'BID' &&
        (w.status === 'CONFIRMED_WALL' || w.status === 'ICEBERG') &&
        price - w.price_level >= 0 &&
        price - w.price_level <= atr * 1.5
    );
    const nearAskWalls = walls.filter(
      (w) =>
        w.side === 'ASK' &&
        (w.status === 'CONFIRMED_WALL' || w.status === 'ICEBERG') &&
        w.price_level - price >= 0 &&
        w.price_level - price <= atr * 1.5
    );

    if (isLong) {
      if (trend.last_closed_bull_confirm) {
        trigScore += 5;
        reasons4.push('已收盘K线确认看涨吞没/长下影企稳');
      }
      if (flowData.sfp_signal === 'BULLISH_SFP_SWEEP') {
        trigScore += 6;
        reasons4.push('已确认刺穿前低止损池并收盘站回(看涨SFP)');
      }
      if (nearBidWalls.length > 0) {
        trigScore += 5;
        reasons4.push(`近端下方存在 ${nearBidWalls.length} 处防欺诈真买墙护盘`);
      }
      if (nearAskWalls.some((w) => w.price_level - price <= atr * 0.5)) {
        trigScore -= 3;
        reasons4.push('紧邻上方存在真卖墙压制');
      }
      if (obi >= 0.15 && vampBps >= 0) {
        trigScore += 3;
        reasons4.push(`盘口深度推力偏多(OBI +${(obi * 100).toFixed(0)}%)`);
      } else if (obi <= -0.25) {
        trigScore -= 2;
      }
      if (algoState.pattern_type === 'TWAP_BUY') {
        trigScore += 4;
        reasons4.push('检出机构 TWAP 算法拆单买入');
      }
    } else {
      if (trend.last_closed_bear_confirm) {
        trigScore += 5;
        reasons4.push('已收盘K线确认看跌吞没/上影受阻');
      }
      if (flowData.sfp_signal === 'BEARISH_SFP_SWEEP') {
        trigScore += 6;
        reasons4.push('已确认刺穿前高流动性后收盘跌回(看跌SFP)');
      }
      if (nearAskWalls.length > 0) {
        trigScore += 5;
        reasons4.push(`近端上方存在 ${nearAskWalls.length} 处防欺诈真卖墙压制`);
      }
      if (nearBidWalls.some((w) => price - w.price_level <= atr * 0.5)) {
        trigScore -= 3;
        reasons4.push('紧邻下方存在真买墙承接');
      }
      if (obi <= -0.15 && vampBps <= 0) {
        trigScore += 3;
        reasons4.push(`盘口深度推力偏空(OBI ${(obi * 100).toFixed(0)}%)`);
      } else if (obi >= 0.25) {
        trigScore -= 2;
      }
      if (algoState.pattern_type === 'TWAP_SELL') {
        trigScore += 4;
        reasons4.push('检出机构 TWAP 算法拆单派发');
      }
    }

    trigScore = Math.min(25, Math.max(3, trigScore));
    const trigReason = reasons4.length
      ? reasons4.join('；')
      : '尚未出现近端真墙承接或已收盘反转K线扳机';

    let washPenalty = 0;
    let washWarning = '';
    if (algoState.pattern_type === 'WASH_TRADING') {
      washPenalty = 28;
      washWarning = algoState.summary_text;
    }

    const total = Math.max(
      10,
      Math.min(99, locScore + posScore + flowScore + trigScore - washPenalty)
    );
    return [
      total,
      {
        location_score: locScore,
        location_reason: locReason,
        position_score: posScore,
        position_reason: posReason,
        flow_cvd_score: flowScore,
        flow_cvd_reason: flowReason,
        trigger_score: trigScore,
        trigger_reason: trigReason,
        wash_penalty: washPenalty,
        wash_warning: washWarning,
      },
    ];
  }

  private emptyVerdict(symbol: string, horizon: HorizonType): HorizonVerdict {
    return {
      symbol,
      horizon,
      grade: 'WAIT',
      direction: 'LONG',
      action_label: '正在同步真实交易所行情...',
      trend_label: '数据同步中',
      total_score: 50,
      long_score: 50,
      short_score: 50,
      current_price: 0,
      entry_low: 0,
      entry_high: 0,
      stop_loss: 0,
      take_profit_1: 0,
      take_profit_2: 0,
      risk_reward: 2.0,
      atr: 0,
      poc_price: 0,
      val_price: 0,
      vah_price: 0,
      summary: '正在从真实公开交易所回填近 7 天多空筹码与 K 线数据...',
      breakdown: {
        location_score: 12,
        location_reason: '同步中',
        position_score: 12,
        position_reason: '同步中',
        flow_cvd_score: 13,
        flow_cvd_reason: '同步中',
        trigger_score: 13,
        trigger_reason: '同步中',
        wash_penalty: 0,
        wash_warning: '',
      },
    };
  }
}

export const resonanceEngine = new ResonanceDecisionEngine();
