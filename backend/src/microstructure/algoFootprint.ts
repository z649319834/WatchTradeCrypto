/**
 * 主力拆单算法指纹 (TWAP) 与庄家对倒刷量 (Wash Trading) 实时识别器
 */
import type { AlgoFootprintState } from '../types/domain.js';

interface TradePrintSample {
  timestampMs: number;
  side: 'BUY' | 'SELL';
  price: number;
  quantity: number;
  quoteUsd: number;
}

function roundLotTwoSigFigs(qty: number): number {
  if (qty <= 0 || !Number.isFinite(qty)) return 0;
  const mag = Math.pow(10, Math.floor(Math.log10(qty)) - 1);
  return Number((Math.round(qty / mag) * mag).toFixed(6));
}

export class SymbolAlgoFootprintDetector {
  public readonly symbol: string;
  private prints: TradePrintSample[] = [];

  constructor(symbol: string) {
    this.symbol = symbol.toUpperCase();
  }

  public addTradePrint(
    timestampMs: number,
    side: 'BUY' | 'SELL',
    price: number,
    quantity: number,
    quoteUsd: number
  ): void {
    if (quoteUsd < 500) return;
    this.prints.push({ timestampMs, side, price, quantity, quoteUsd });
    if (this.prints.length > 400) {
      this.prints.splice(0, this.prints.length - 400);
    }
  }

  public analyze(recentOiChangePct = 0): AlgoFootprintState {
    const cutoffMs = Date.now() - 10 * 60 * 1000;
    const samples = this.prints.filter((p) => p.timestampMs >= cutoffMs);

    if (samples.length < 18) {
      return {
        pattern_type: 'NORMAL',
        confidence: 0,
        interval_regularity: 0,
        lot_clustering: 0,
        dominant_lot_size: 0,
        summary_text: '当前为常规市场散户与做市自由交投，未见明显算法拆单或对倒异常。',
      };
    }

    const intervals: number[] = [];
    for (let i = 1; i < samples.length; i++) {
      if (samples[i].timestampMs >= samples[i - 1].timestampMs) {
        intervals.push(Math.max(1, samples[i].timestampMs - samples[i - 1].timestampMs) / 1000.0);
      }
    }

    let intervalRegularity = 0;
    if (intervals.length > 0) {
      const meanDt = intervals.reduce((a, b) => a + b, 0) / intervals.length;
      const variance =
        intervals.reduce((acc, dt) => acc + Math.pow(dt - meanDt, 2), 0) / intervals.length;
      const stdDt = Math.sqrt(variance);
      const cv = meanDt > 0 ? stdDt / meanDt : 2.0;
      intervalRegularity = Math.max(0, Math.min(1, 1.0 / (1.0 + 0.65 * cv)));
    }

    const counts = new Map<number, number>();
    for (const s of samples) {
      if (s.quantity > 0) {
        const b = roundLotTwoSigFigs(s.quantity);
        counts.set(b, (counts.get(b) ?? 0) + 1);
      }
    }
    const sortedLots = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
    const dominantLot = sortedLots.length ? sortedLots[0][0] : 0;
    const top2Count = sortedLots.slice(0, 2).reduce((acc, [, c]) => acc + c, 0);
    const lotClustering = Math.min(1.0, (top2Count / samples.length) * 1.45);

    let buyUsd = 0;
    let sellUsd = 0;
    for (const s of samples) {
      if (s.side === 'BUY') buyUsd += s.quoteUsd;
      else sellUsd += s.quoteUsd;
    }
    const totalUsd = buyUsd + sellUsd;
    const buyRatio = totalUsd > 0 ? buyUsd / totalUsd : 0.5;
    const priceChangePct =
      samples[0].price > 0
        ? (samples[samples.length - 1].price - samples[0].price) / samples[0].price
        : 0;

    const algoIntensity = 0.55 * lotClustering + 0.45 * intervalRegularity;

    let alternatingFlips = 0;
    for (let i = 1; i < samples.length; i++) {
      if (samples[i].side !== samples[i - 1].side) {
        alternatingFlips++;
      }
    }
    const flipRate = alternatingFlips / Math.max(1, samples.length - 1);

    if (
      algoIntensity >= 0.48 &&
      buyRatio >= 0.42 &&
      buyRatio <= 0.58 &&
      flipRate >= 0.55 &&
      Math.abs(recentOiChangePct) < 0.35
    ) {
      return {
        pattern_type: 'WASH_TRADING',
        confidence: Math.min(96, Number((algoIntensity * 115).toFixed(1))),
        interval_regularity: Number(intervalRegularity.toFixed(3)),
        lot_clustering: Number(lotClustering.toFixed(3)),
        dominant_lot_size: dominantLot,
        summary_text: `🚨 检测到高频等手数(${dominantLot})双向交替对敲，但真实合约持仓无净增长，疑似庄家对倒刷量制造虚假热度，系统已自动激活诱多排雷保护！`,
      };
    }

    if (algoIntensity >= 0.45 && buyRatio >= 0.68 && priceChangePct >= -0.002) {
      return {
        pattern_type: 'TWAP_BUY',
        confidence: Math.min(95, Number(((algoIntensity * 0.6 + buyRatio * 0.4) * 105).toFixed(1))),
        interval_regularity: Number(intervalRegularity.toFixed(3)),
        lot_clustering: Number(lotClustering.toFixed(3)),
        dominant_lot_size: dominantLot,
        summary_text: `🤖 识别到机构 TWAP 买方拆单算法正在运行（典型拆单手数 ~${dominantLot}，主动买占比 ${(buyRatio * 100).toFixed(0)}%），大资金持续吸筹推升中。`,
      };
    }

    if (algoIntensity >= 0.45 && buyRatio <= 0.32 && priceChangePct <= 0.002) {
      return {
        pattern_type: 'TWAP_SELL',
        confidence: Math.min(
          95,
          Number(((algoIntensity * 0.6 + (1.0 - buyRatio) * 0.4) * 105).toFixed(1))
        ),
        interval_regularity: Number(intervalRegularity.toFixed(3)),
        lot_clustering: Number(lotClustering.toFixed(3)),
        dominant_lot_size: dominantLot,
        summary_text: `🤖 识别到机构 TWAP 卖方拆单算法持续派发（典型拆单手数 ~${dominantLot}，主动卖占比 ${((1 - buyRatio) * 100).toFixed(0)}%），上方存在程序化抛压。`,
      };
    }

    return {
      pattern_type: 'NORMAL',
      confidence: Number((algoIntensity * 50).toFixed(1)),
      interval_regularity: Number(intervalRegularity.toFixed(3)),
      lot_clustering: Number(lotClustering.toFixed(3)),
      dominant_lot_size: dominantLot,
      summary_text: '交投节奏自然，未发现异常对倒刷量，多空按市场真实流动性博弈。',
    };
  }
}

export class AlgoFootprintRegistry {
  private detectors = new Map<string, SymbolAlgoFootprintDetector>();

  public getDetector(symbol: string): SymbolAlgoFootprintDetector {
    const sym = symbol.toUpperCase();
    let det = this.detectors.get(sym);
    if (!det) {
      det = new SymbolAlgoFootprintDetector(sym);
      this.detectors.set(sym, det);
    }
    return det;
  }
}

export const algoFootprintRegistry = new AlgoFootprintRegistry();
