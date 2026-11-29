/**
 * 现价 ±3% 核心盘口追踪与挂单墙防欺诈过滤引擎 (Anti-Spoofing & Iceberg & VAMP/OBI)
 */
import { configManager } from '../config/configManager.js';
import type { MicrostructureSnapshot, OrderbookWallState } from '../types/domain.js';

interface WallMeta {
  side: 'BID' | 'ASK';
  price: number;
  firstSeenMs: number;
  maxQty: number;
  currQty: number;
  tradedQty: number;
  wasApproached: boolean;
}

function roundNum(val: number, decimals: number): number {
  return Number(val.toFixed(decimals));
}

export class SymbolOrderbookTracker {
  public readonly symbol: string;
  private bids = new Map<number, number>();
  private asks = new Map<number, number>();
  public midPrice = 0;
  public lastUpdateId = 0;
  private wallMeta = new Map<string, WallMeta>();
  private recentSpoofs: OrderbookWallState[] = [];

  constructor(symbol: string) {
    this.symbol = symbol.toUpperCase();
  }

  private makeKey(side: 'BID' | 'ASK', price: number): string {
    return `${side}:${price}`;
  }

  public updateFromDepthSnapshot(
    bids: Array<[number, number]>,
    asks: Array<[number, number]>,
    updateId = 0
  ): void {
    const cfg = configManager.getConfig().microstructure;
    const depthPct = Number(cfg.depth_range_pct || 0.03);
    const wallMult = Number(cfg.wall_min_multiple || 3.5);
    const approachPct = Number(cfg.spoof_approach_pct || 0.0018);
    const spoofRatioThresh = Number(cfg.spoof_pull_ratio || 0.8);
    const nowMs = Date.now();

    const positiveBids = bids.filter((b) => b[0] > 0 && b[1] > 0);
    const positiveAsks = asks.filter((a) => a[0] > 0 && a[1] > 0);
    if (!positiveBids.length || !positiveAsks.length) {
      return;
    }

    const bestBid = Math.max(...positiveBids.map((b) => b[0]));
    const bestAsk = Math.min(...positiveAsks.map((a) => a[0]));
    if (bestBid <= 0 || bestAsk <= 0) {
      return;
    }

    const mid = (bestBid + bestAsk) / 2.0;
    this.midPrice = mid;
    if (updateId > 0) {
      this.lastUpdateId = updateId;
    }

    const minP = mid * (1.0 - depthPct);
    const maxP = mid * (1.0 + depthPct);

    const newBids = new Map<number, number>();
    for (const [p, q] of positiveBids) {
      if (p >= minP && p <= mid * 1.001) {
        newBids.set(roundNum(p, 6), q);
      }
    }

    const newAsks = new Map<number, number>();
    for (const [p, q] of positiveAsks) {
      if (p >= mid * 0.999 && p <= maxP) {
        newAsks.set(roundNum(p, 6), q);
      }
    }

    const allQtys = [...newBids.values(), ...newAsks.values()];
    const avgQty = allQtys.length ? allQtys.reduce((a, b) => a + b, 0) / allQtys.length : 1.0;
    const wallThresholdQty = avgQty * wallMult;

    // 1. 检查已追踪的大单墙是否发生未成交撤单逃跑 (Spoofing)
    for (const [key, meta] of Array.from(this.wallMeta.entries())) {
      const currentBook = meta.side === 'BID' ? newBids : newAsks;
      const currQty = currentBook.get(meta.price) ?? 0;

      if (meta.price < minP || meta.price > maxP) {
        this.wallMeta.delete(key);
        continue;
      }

      const distPct = mid > 0 ? Math.abs(meta.price - mid) / mid : 1.0;
      if (distPct <= approachPct * 2.5) {
        meta.wasApproached = true;
      }

      if (meta.maxQty > 0 && currQty < meta.maxQty * 0.3) {
        const vanishedQty = Math.max(0, meta.maxQty - currQty);
        const untradedVanished = Math.max(0, vanishedQty - meta.tradedQty);
        const pullRatio = vanishedQty > 0 ? untradedVanished / vanishedQty : 0;

        if (meta.wasApproached && pullRatio >= spoofRatioThresh) {
          const ageSec = Math.max(0.1, (nowMs - meta.firstSeenMs) / 1000.0);
          this.recentSpoofs.unshift({
            price_level: meta.price,
            side: meta.side,
            visible_qty: roundNum(currQty, 4),
            visible_usd: roundNum(meta.maxQty * meta.price, 2),
            max_visible_qty: roundNum(meta.maxQty, 4),
            traded_against_qty: roundNum(meta.tradedQty, 4),
            first_seen_ms: meta.firstSeenMs,
            age_seconds: roundNum(ageSec, 1),
            age_weight: 0,
            pull_ratio: roundNum(pullRatio, 3),
            iceberg_ratio: meta.maxQty > 0 ? roundNum(meta.tradedQty / meta.maxQty, 2) : 0,
            status: 'SPOOF_PULLED',
          });
          if (this.recentSpoofs.length > 25) {
            this.recentSpoofs.length = 25;
          }
        }
        this.wallMeta.delete(key);
      } else {
        meta.currQty = currQty;
        if (currQty > meta.maxQty) {
          meta.maxQty = currQty;
        }
      }
    }

    // 2. 扫描当前盘口新出现的候选大额挂单墙
    const scanSide = (side: 'BID' | 'ASK', book: Map<number, number>) => {
      for (const [price, qty] of book.entries()) {
        if (qty >= wallThresholdQty) {
          const key = this.makeKey(side, price);
          if (!this.wallMeta.has(key)) {
            this.wallMeta.set(key, {
              side,
              price,
              firstSeenMs: nowMs,
              maxQty: qty,
              currQty: qty,
              tradedQty: 0,
              wasApproached: Math.abs(price - mid) / mid <= approachPct * 2.0,
            });
          }
        }
      }
    };
    scanSide('BID', newBids);
    scanSide('ASK', newAsks);

    this.bids = newBids;
    this.asks = newAsks;
  }

  public recordTradeExecution(
    price: number,
    quantity: number,
    isBuyerAggressor: boolean
  ): void {
    if (!this.wallMeta.size || this.midPrice <= 0) return;
    const targetSide: 'BID' | 'ASK' = isBuyerAggressor ? 'ASK' : 'BID';
    const tolerance = this.midPrice * 0.0006;

    for (const meta of this.wallMeta.values()) {
      if (meta.side === targetSide && Math.abs(meta.price - price) <= tolerance) {
        meta.tradedQty += quantity;
      }
    }
  }

  public getMicrostructureSnapshot(): MicrostructureSnapshot {
    const cfg = configManager.getConfig().microstructure;
    const tau = Math.max(10, Number(cfg.age_tau_seconds || 90));
    const icebergThresh = Number(cfg.iceberg_fill_ratio || 1.5);
    const nowMs = Date.now();

    const sortedBids = Array.from(this.bids.entries())
      .sort((a, b) => b[0] - a[0])
      .slice(0, 20);
    const sortedAsks = Array.from(this.asks.entries())
      .sort((a, b) => a[0] - b[0])
      .slice(0, 20);

    if (!sortedBids.length || !sortedAsks.length) {
      return {
        mid_price: this.midPrice,
        vamp_price: this.midPrice,
        vamp_bias_bps: 0,
        obi_top20: 0,
        active_walls: [],
        recent_spoofs: this.recentSpoofs.slice(0, 8),
      };
    }

    const topN = Math.min(10, sortedBids.length, sortedAsks.length);
    let crossNum = 0;
    let totalTopQty = 0;
    for (let i = 0; i < topN; i++) {
      const [bP, bQ] = sortedBids[i];
      const [aP, aQ] = sortedAsks[i];
      crossNum += bP * aQ + aP * bQ;
      totalTopQty += bQ + aQ;
    }

    const mid = (sortedBids[0][0] + sortedAsks[0][0]) / 2.0;
    const vamp = totalTopQty > 0 ? crossNum / totalTopQty : mid;
    const vampBiasBps = mid > 0 ? ((vamp - mid) / mid) * 10000.0 : 0;

    const sumBid20 = sortedBids.reduce((acc, [, q]) => acc + q, 0);
    const sumAsk20 = sortedAsks.reduce((acc, [, q]) => acc + q, 0);
    const denom = sumBid20 + sumAsk20;
    const obi = denom > 0 ? (sumBid20 - sumAsk20) / denom : 0;

    const activeWalls: OrderbookWallState[] = [];
    for (const meta of this.wallMeta.values()) {
      const currQty = meta.currQty;
      const maxQty = Math.max(currQty, meta.maxQty);
      const tradedQty = meta.tradedQty;
      const ageSec = Math.max(0, (nowMs - meta.firstSeenMs) / 1000.0);
      const ageWeight = 1.0 - Math.exp(-ageSec / tau);
      const icebergRatio = maxQty > 0 ? tradedQty / maxQty : 0;

      let status: OrderbookWallState['status'] = 'CANDIDATE';
      if (icebergRatio >= icebergThresh && currQty > 0) {
        status = 'ICEBERG';
      } else if (ageWeight >= 0.55 || (maxQty > 0 && tradedQty / maxQty >= 0.35 && currQty >= maxQty * 0.5)) {
        status = 'CONFIRMED_WALL';
      }

      activeWalls.push({
        price_level: meta.price,
        side: meta.side,
        visible_qty: roundNum(currQty, 4),
        visible_usd: roundNum(currQty * meta.price, 2),
        max_visible_qty: roundNum(maxQty, 4),
        traded_against_qty: roundNum(tradedQty, 4),
        first_seen_ms: meta.firstSeenMs,
        age_seconds: roundNum(ageSec, 1),
        age_weight: roundNum(ageWeight, 3),
        pull_ratio: 0,
        iceberg_ratio: roundNum(icebergRatio, 2),
        status,
      });
    }

    activeWalls.sort((a, b) => {
      const scoreA = a.visible_usd * (a.status === 'ICEBERG' ? 1.5 : Math.max(0.2, a.age_weight));
      const scoreB = b.visible_usd * (b.status === 'ICEBERG' ? 1.5 : Math.max(0.2, b.age_weight));
      return scoreB - scoreA;
    });

    return {
      mid_price: roundNum(mid, 6),
      vamp_price: roundNum(vamp, 6),
      vamp_bias_bps: roundNum(vampBiasBps, 2),
      obi_top20: roundNum(obi, 4),
      active_walls: activeWalls.slice(0, 12),
      recent_spoofs: this.recentSpoofs.slice(0, 8),
    };
  }
}

export class OrderbookRegistry {
  private trackers = new Map<string, SymbolOrderbookTracker>();

  public getTracker(symbol: string): SymbolOrderbookTracker {
    const sym = symbol.toUpperCase();
    let tracker = this.trackers.get(sym);
    if (!tracker) {
      tracker = new SymbolOrderbookTracker(sym);
      this.trackers.set(sym, tracker);
    }
    return tracker;
  }
}

export const orderbookRegistry = new OrderbookRegistry();
