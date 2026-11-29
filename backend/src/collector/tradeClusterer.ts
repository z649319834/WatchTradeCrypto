/**
 * 50ms 时间切片同向碎单聚簇还原器
 * 将同一机构扫单瞬间击穿多个限价单产生的多笔碎单合并还原为一笔完整大单
 */
import type { MarketType } from '../types/domain.js';

export interface ClusteredRawPrint {
  symbol: string;
  marketType: MarketType;
  isBuyerAggressor: boolean;
  price: number;
  quantity: number;
  tradeCount: number;
  slippageTicks: number;
  timestampMs: number;
}

interface ActiveCluster {
  symbol: string;
  marketType: MarketType;
  isBuy: boolean;
  startTs: number;
  totalQty: number;
  totalQuote: number;
  prices: Set<number>;
  count: number;
}

export class TradeClusterer {
  private readonly clusters = new Map<string, ActiveCluster>();
  private readonly onFlush: (print: ClusteredRawPrint) => void;

  constructor(onFlush: (print: ClusteredRawPrint) => void) {
    this.onFlush = onFlush;
  }

  private makeKey(marketType: MarketType, symbol: string): string {
    return `${marketType}:${symbol}`;
  }

  public ingest(
    marketType: MarketType,
    symbol: string,
    isBuyerAggressor: boolean,
    price: number,
    quantity: number,
    timestampMs: number,
    windowMs = 50
  ): void {
    if (price <= 0 || quantity <= 0) return;
    const sym = symbol.toUpperCase();
    const key = this.makeKey(marketType, sym);
    const cur = this.clusters.get(key);
    const roundedP = Number(price.toFixed(6));

    if (
      cur &&
      cur.isBuy === isBuyerAggressor &&
      Math.abs(timestampMs - cur.startTs) <= windowMs
    ) {
      cur.totalQty += quantity;
      cur.totalQuote += price * quantity;
      cur.prices.add(roundedP);
      cur.count += 1;
      return;
    }

    if (cur) {
      this.emitCluster(cur);
    }

    this.clusters.set(key, {
      symbol: sym,
      marketType,
      isBuy: isBuyerAggressor,
      startTs: timestampMs,
      totalQty: quantity,
      totalQuote: price * quantity,
      prices: new Set([roundedP]),
      count: 1,
    });
  }

  public flushExpired(maxAgeMs = 80, force = false): void {
    const nowMs = Date.now();
    for (const [key, cur] of Array.from(this.clusters.entries())) {
      if (force || nowMs - cur.startTs >= maxAgeMs) {
        this.emitCluster(cur);
        this.clusters.delete(key);
      }
    }
  }

  private emitCluster(cur: ActiveCluster): void {
    const avgPrice = cur.totalQuote / Math.max(1e-12, cur.totalQty);
    this.onFlush({
      symbol: cur.symbol,
      marketType: cur.marketType,
      isBuyerAggressor: cur.isBuy,
      price: Number(avgPrice.toFixed(6)),
      quantity: cur.totalQty,
      tradeCount: cur.count,
      slippageTicks: Math.max(0, cur.prices.size - 1),
      timestampMs: cur.startTs,
    });
  }
}
