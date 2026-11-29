/**
 * 跨交易所实时价格预言机与北京时间 (UTC+8) 开盘基准计算器 (PriceOracle)
 * 核心职责：
 * 1. 维护每个监控币种的最新实时价格、北京时间今日 00:00 (UTC+8) 开盘价与涨跌幅、滚动 24h 涨跌幅；
 * 2. 每 15 秒从多个独立公开源采集跨所参考中位价，拦截偏离 >3% 的异常离群脏数据。
 */
import { configManager } from '../config/configManager.js';
import { fetchJson } from './httpClient.js';

const BEIJING_OFFSET_MS = 8 * 3600 * 1000;

/** 获取当前时刻所属的【北京时间 (UTC+8) 今日 00:00:00】对应的毫秒时间戳 */
export function getBeijingMidnightMs(nowMs = Date.now()): number {
  return Math.floor((nowMs + BEIJING_OFFSET_MS) / 86_400_000) * 86_400_000 - BEIJING_OFFSET_MS;
}

function computeMedian(values: number[]): number {
  const valid = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!valid.length) return 0;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 === 1 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
}

export class PriceOracle {
  public readonly latestPrices = new Map<string, number>();
  /** 滚动 24 小时涨跌幅 (%) */
  public readonly rollingChange24hPct = new Map<string, number>();
  /** 北京时间 00:00 (UTC+8) 基准开盘价记录 */
  private readonly beijingDayOpen = new Map<string, { midnightMs: number; openPrice: number }>();
  public readonly lastUpdateMs = new Map<string, number>();
  private readonly referenceMedians = new Map<string, { median: number; updatedAt: number }>();

  public setBeijingOpenPrice(symbol: string, openPrice: number, nowMs = Date.now()): void {
    if (!Number.isFinite(openPrice) || openPrice <= 0) return;
    const sym = symbol.toUpperCase();
    const midnightMs = getBeijingMidnightMs(nowMs);
    this.beijingDayOpen.set(sym, { midnightMs, openPrice });
  }

  public getBeijingOpenPrice(symbol: string): number {
    const sym = symbol.toUpperCase();
    const rec = this.beijingDayOpen.get(sym);
    if (!rec) return 0;
    const curMidnight = getBeijingMidnightMs();
    if (rec.midnightMs !== curMidnight) {
      // 跨过北京时间 00:00 零点时，自动以最新现价滚动开启新一天基准
      const curPrice = this.latestPrices.get(sym) ?? rec.openPrice;
      this.beijingDayOpen.set(sym, { midnightMs: curMidnight, openPrice: curPrice });
      return curPrice;
    }
    return rec.openPrice;
  }

  public validateAndUpdatePrice(
    symbol: string,
    price: number,
    rolling24hPct?: number,
    openUtc8Price?: number
  ): boolean {
    if (!Number.isFinite(price) || price <= 0) {
      return false;
    }
    const sym = symbol.toUpperCase();
    const maxDevPct = Math.max(
      1.0,
      Number(configManager.getConfig().collector.price_sanity_deviation_pct || 3.0)
    );

    const ref = this.referenceMedians.get(sym);
    if (ref && ref.median > 0 && Date.now() - ref.updatedAt < 90_000) {
      const devPct = (Math.abs(price - ref.median) / ref.median) * 100;
      if (devPct > maxDevPct) {
        console.warn(
          `[PriceOracle] 拦截异常偏离报价 ${sym}: 收到 $${price}, 跨所中位锚定 $${ref.median.toFixed(4)} (偏差 ${devPct.toFixed(2)}% > ${maxDevPct}%)`
        );
        return false;
      }
    }

    this.latestPrices.set(sym, price);
    this.lastUpdateMs.set(sym, Date.now());
    if (typeof rolling24hPct === 'number' && Number.isFinite(rolling24hPct)) {
      this.rollingChange24hPct.set(sym, Number(rolling24hPct.toFixed(2)));
    }
    if (typeof openUtc8Price === 'number' && openUtc8Price > 0) {
      this.setBeijingOpenPrice(sym, openUtc8Price);
    }
    return true;
  }

  public getPrice(symbol: string): number {
    return this.latestPrices.get(symbol.toUpperCase()) ?? 0;
  }

  /**
   * 获取北京时间今日 (UTC+8 00:00 起算) 涨跌幅百分比；若尚无 00:00 基准则回退滚动 24h 涨跌幅
   */
  public getChange24hPct(symbol: string): number {
    const sym = symbol.toUpperCase();
    const curPrice = this.getPrice(sym);
    const openUtc8 = this.getBeijingOpenPrice(sym);
    if (curPrice > 0 && openUtc8 > 0) {
      return Number((((curPrice - openUtc8) / openUtc8) * 100).toFixed(2));
    }
    return this.rollingChange24hPct.get(sym) ?? 0;
  }

  public getRollingChange24hPct(symbol: string): number {
    return this.rollingChange24hPct.get(symbol.toUpperCase()) ?? this.getChange24hPct(symbol);
  }

  public async refreshCrossExchangeReference(symbols: string[]): Promise<void> {
    if (!symbols.length) return;
    const cfg = configManager.getConfig().collector;

    await Promise.all(
      symbols.map(async (rawSym) => {
        const sym = rawSym.toUpperCase();
        const baseCoin = sym.replace(/USDT$/, '');
        const okxInst = `${baseCoin}-USDT-SWAP`;

        const [bnVision, okxSwap, bitgetFut] = await Promise.all([
          fetchJson<{ price?: string }>(
            `${cfg.binance_vision_rest}/api/v3/ticker/price?symbol=${sym}`,
            undefined,
            4500
          ),
          fetchJson<{ data?: Array<{ last?: string; sodUtc8?: string; open24h?: string }> }>(
            `${cfg.okx_rest}/api/v5/market/ticker?instId=${okxInst}`,
            undefined,
            4500
          ),
          fetchJson<{ data?: Array<{ lastPr?: string; change24h?: string }> }>(
            `${cfg.bitget_rest}/api/v2/mix/market/ticker?productType=USDT-FUTURES&symbol=${sym}`,
            undefined,
            4500
          ),
        ]);

        const samples: number[] = [];
        const pBn = Number(bnVision.data?.price || 0);
        if (pBn > 0) samples.push(pBn);

        const okxItem = okxSwap.data?.data?.[0];
        const pOkx = Number(okxItem?.last || 0);
        if (pOkx > 0) samples.push(pOkx);

        const bgItem = bitgetFut.data?.data?.[0];
        const pBg = Number(bgItem?.lastPr || 0);
        if (pBg > 0) samples.push(pBg);

        if (samples.length > 0) {
          const median = computeMedian(samples);
          this.referenceMedians.set(sym, { median, updatedAt: Date.now() });
          if (!this.latestPrices.has(sym) || (this.latestPrices.get(sym) ?? 0) <= 0) {
            this.latestPrices.set(sym, median);
            this.lastUpdateMs.set(sym, Date.now());
          }
          const sodUtc8 = Number(okxItem?.sodUtc8 || 0);
          if (sodUtc8 > 0 && !this.beijingDayOpen.has(sym)) {
            this.setBeijingOpenPrice(sym, sodUtc8);
          }
          if (!this.rollingChange24hPct.has(sym) && okxItem) {
            const open24 = Number(okxItem.open24h || 0);
            if (open24 > 0 && pOkx > 0) {
              this.rollingChange24hPct.set(
                sym,
                Number((((pOkx - open24) / open24) * 100).toFixed(2))
              );
            }
          }
        }
      })
    );
  }
}

export const priceOracle = new PriceOracle();
