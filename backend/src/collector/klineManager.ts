/**
 * 多周期实盘 K 线按需拉取、缺口自愈、跨源清洗与实时末根 K 线缝合管理器 (KlineManager)
 * 支持周期：1m (亦供分时图使用) / 5m / 15m / 1h / 4h / 1d (日线)
 * 核心保障：
 * 1. 自动按当前生效主交易所 (OKX / Binance / Bitget) 瀑布拉取最新真实合约 K 线，杜绝休眠唤醒后 K 线断更；
 * 2. 现货双流优先采用 Binance Vision 免限流镜像获取全周期原生精确 taker_buy_quote，驱动双 CVD 副图全周期联动；
 * 3. 严格清洗 OHLC 异常毛刺、按时间戳升序去重，并将最新未闭合 K 线实时锚定至最新成交价 (livePrice)。
 */
import { configManager } from '../config/configManager.js';
import { marketRepo } from '../storage/repositories.js';
import type { ExchangeId, KlineBar, KlineInterval, MarketType } from '../types/domain.js';
import { fetchJson } from './httpClient.js';

export const INTERVAL_MS_MAP: Record<KlineInterval, number> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000,
};

const CACHE_TTL_MS: Record<KlineInterval, number> = {
  '1m': 6_000,
  '5m': 8_000,
  '15m': 12_000,
  '1h': 15_000,
  '4h': 20_000,
  '1d': 25_000,
};

const OKX_BAR_MAP: Record<KlineInterval, string> = {
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
  '1h': '1H',
  '4h': '4H',
  '1d': '1D',
};

const BITGET_FUT_GRANULARITY: Record<KlineInterval, string> = {
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
  '1h': '1H',
  '4h': '4H',
  '1d': '1D',
};

interface CacheEntry {
  fetchedAtMs: number;
  exchange: ExchangeId;
  futuresBars: KlineBar[];
  spotBars: KlineBar[];
}

function sanitizeAndSortBars(bars: KlineBar[], refPrice: number): KlineBar[] {
  const dedup = new Map<number, KlineBar>();
  for (const b of bars) {
    if (
      !Number.isFinite(b.open_time) ||
      b.open_time <= 0 ||
      !Number.isFinite(b.open) ||
      !Number.isFinite(b.high) ||
      !Number.isFinite(b.low) ||
      !Number.isFinite(b.close) ||
      b.open <= 0 ||
      b.low <= 0 ||
      b.close <= 0
    ) {
      continue;
    }
    const cleanHigh = Math.max(b.high, b.open, b.close);
    const cleanLow = Math.min(b.low, b.open, b.close);
    // 剔除偏离当前参考价超过 85% 的极端脏数据（如跨年陈旧残留或测试污染）
    if (refPrice > 0 && (cleanCloseRatioOut(b.close, refPrice) || cleanHigh / cleanLow > 3.5)) {
      continue;
    }
    dedup.set(b.open_time, {
      ...b,
      high: cleanHigh,
      low: cleanLow,
    });
  }
  return Array.from(dedup.values()).sort((a, b) => a.open_time - b.open_time);
}

function cleanCloseRatioOut(close: number, refPrice: number): boolean {
  const ratio = close / refPrice;
  return ratio > 4.0 || ratio < 0.2;
}

/**
 * 将实时最新现价无缝缝合到最后一根 K 线上（若已跨入新周期槽位但交易所尚未推新柱，则自动生成当前周期新 K 线）
 */
export function stitchLivePriceToBars(
  bars: KlineBar[],
  symbol: string,
  interval: KlineInterval,
  livePrice: number
): KlineBar[] {
  if (!bars.length || !(livePrice > 0) || !Number.isFinite(livePrice)) {
    return bars;
  }

  const out = bars.map((b) => ({ ...b }));
  const last = out[out.length - 1];
  const stepMs = INTERVAL_MS_MAP[interval];
  const nowMs = Date.now();

  // 日线因不同交易所开盘对齐时区不同 (UTC 00:00 vs UTC+8 00:00)，仅当超期完整 1 天以上才补新柱，否则更新最后一根
  if (nowMs > last.close_time && nowMs - last.open_time < stepMs * 2.2 && interval !== '1d') {
    const nextOpenTime = last.open_time + stepMs;
    out.push({
      symbol: symbol.toUpperCase(),
      market_type: last.market_type,
      interval,
      open_time: nextOpenTime,
      close_time: nextOpenTime + stepMs - 1,
      open: last.close,
      high: Math.max(last.close, livePrice),
      low: Math.min(last.close, livePrice),
      close: livePrice,
      volume: 0,
      quote_volume: 0,
      taker_buy_quote: 0,
      is_closed: false,
    });
  } else {
    last.close = livePrice;
    last.high = Math.max(last.high, livePrice);
    last.low = Math.min(last.low, livePrice);
    last.is_closed = false;
  }

  return out;
}

class MultiIntervalKlineManager {
  private cache = new Map<string, CacheEntry>();
  private inflight = new Map<string, Promise<CacheEntry | null>>();

  public invalidateSymbol(symbol?: string): void {
    if (!symbol) {
      this.cache.clear();
      return;
    }
    const prefix = `${symbol.toUpperCase()}:`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
      }
    }
  }

  public async getFreshKlines(params: {
    symbol: string;
    interval: KlineInterval;
    limit: number;
    preferredExchange: ExchangeId;
    livePrice: number;
  }): Promise<{ futuresBars: KlineBar[]; spotBars: KlineBar[] }> {
    const sym = params.symbol.toUpperCase();
    const { interval, limit, preferredExchange, livePrice } = params;
    const cacheKey = `${sym}:${interval}`;
    const nowMs = Date.now();
    const stepMs = INTERVAL_MS_MAP[interval];

    const cached = this.cache.get(cacheKey);
    if (
      cached &&
      cached.exchange === preferredExchange &&
      cached.futuresBars.length >= Math.min(limit, 180) &&
      (cached.futuresBars.length >= limit - 5 || limit > 250) &&
      nowMs - cached.fetchedAtMs <= CACHE_TTL_MS[interval]
    ) {
      const lastOpen = cached.futuresBars[cached.futuresBars.length - 1]?.open_time ?? 0;
      if (nowMs - lastOpen <= stepMs * 1.5) {
        return {
          futuresBars: stitchLivePriceToBars(
            cached.futuresBars.slice(-limit),
            sym,
            interval,
            livePrice
          ),
          spotBars: cached.spotBars.slice(-limit),
        };
      }
    }

    let pending = this.inflight.get(cacheKey);
    if (!pending) {
      pending = this.fetchFromProviders(sym, interval, Math.max(limit, 180), preferredExchange, livePrice)
        .finally(() => {
          this.inflight.delete(cacheKey);
        });
      this.inflight.set(cacheKey, pending);
    }

    const fresh = await pending;
    if (fresh && fresh.futuresBars.length > 0) {
      return {
        futuresBars: stitchLivePriceToBars(
          fresh.futuresBars.slice(-limit),
          sym,
          interval,
          livePrice
        ),
        spotBars: fresh.spotBars.slice(-limit),
      };
    }

    // 网络瞬断兜底：从本地 SQLite 读取最近历史 K 线并缝合现价
    const dbFut = sanitizeAndSortBars(
      marketRepo.getKlines(sym, interval, 'futures', limit),
      livePrice
    );
    const dbSpot = sanitizeAndSortBars(
      marketRepo.getKlines(sym, interval, 'spot', limit),
      livePrice
    );
    return {
      futuresBars: stitchLivePriceToBars(dbFut, sym, interval, livePrice),
      spotBars: dbSpot,
    };
  }

  private async fetchFromProviders(
    symbol: string,
    interval: KlineInterval,
    limit: number,
    preferredExchange: ExchangeId,
    refPrice: number
  ): Promise<CacheEntry | null> {
    const order: ExchangeId[] = [
      preferredExchange,
      ...(['okx', 'binance', 'bitget'] as ExchangeId[]).filter((x) => x !== preferredExchange),
    ];

    const spotPromise = this.fetchSpotVisionBars(symbol, interval, limit);
    const binanceFutRefPromise =
      preferredExchange !== 'binance'
        ? this.fetchBinanceFuturesBars(symbol, interval, limit).catch(() => [] as KlineBar[])
        : Promise.resolve([] as KlineBar[]);

    let futuresBars: KlineBar[] = [];
    let usedEx: ExchangeId = preferredExchange;

    for (const ex of order) {
      try {
        const bars =
          ex === 'okx'
            ? await this.fetchOkxFuturesBars(symbol, interval, limit)
            : ex === 'binance'
              ? await this.fetchBinanceFuturesBars(symbol, interval, limit)
              : await this.fetchBitgetFuturesBars(symbol, interval, limit);

        const cleaned = sanitizeAndSortBars(bars, refPrice);
        if (cleaned.length > 0) {
          futuresBars = cleaned;
          usedEx = ex;
          break;
        }
      } catch {
        // 尝试下一顺位源
      }
    }

    if (!futuresBars.length) {
      return null;
    }

    let spotBars = sanitizeAndSortBars(await spotPromise, refPrice);
    if (!spotBars.length && usedEx === 'okx') {
      spotBars = sanitizeAndSortBars(await this.fetchOkxSpotBars(symbol, interval, limit), refPrice);
    }

    // 关键修复：OKX / Bitget 公开 K 线 REST 接口不返回真实 taker_buy_quote。
    // 当主行情源为 OKX/Bitget 时，优先按同时间戳对齐叠加 Binance 永续合约真实主动买占比（失败则回退对齐 Binance Vision 现货真实主动买占比），彻底根除用 (close-low)/range 伪造 64% 假主动买盘的同义反复污染！
    if (usedEx !== 'binance') {
      const bnFutBars = await binanceFutRefPromise;
      const bnFutRatioMap = new Map<number, number>();
      for (const bf of bnFutBars) {
        if (bf.quote_volume > 0) {
          bnFutRatioMap.set(bf.open_time, bf.taker_buy_quote / bf.quote_volume);
        }
      }
      const spotRatioMap = new Map<number, number>();
      for (const sb of spotBars) {
        if (sb.quote_volume > 0) {
          spotRatioMap.set(sb.open_time, sb.taker_buy_quote / sb.quote_volume);
        }
      }

      futuresBars = futuresBars.map((fb) => {
        const realRatio = bnFutRatioMap.get(fb.open_time) ?? spotRatioMap.get(fb.open_time);
        if (realRatio !== undefined && Number.isFinite(realRatio)) {
          const clamped = Math.min(0.95, Math.max(0.05, realRatio));
          return {
            ...fb,
            taker_buy_quote: Number((fb.quote_volume * clamped).toFixed(2)),
          };
        }
        return fb;
      });
    }

    // 同步落库替换该币种对应周期的 K 线，消除跨所残留污染并供信号引擎复用
    try {
      marketRepo.replaceIntervalKlines(symbol, 'futures', interval, futuresBars);
      if (spotBars.length > 0) {
        marketRepo.replaceIntervalKlines(symbol, 'spot', interval, spotBars);
      }
    } catch {
      // ignore db lock
    }

    const entry: CacheEntry = {
      fetchedAtMs: Date.now(),
      exchange: usedEx,
      futuresBars,
      spotBars,
    };
    this.cache.set(`${symbol}:${interval}`, entry);
    return entry;
  }

  private async fetchOkxFuturesBars(
    symbol: string,
    interval: KlineInterval,
    limit: number
  ): Promise<KlineBar[]> {
    const swapId = `${symbol.replace(/USDT$/, '')}-USDT-SWAP`;
    return this.fetchOkxBarsCommon(swapId, symbol, 'futures', interval, limit, true);
  }

  private async fetchOkxSpotBars(
    symbol: string,
    interval: KlineInterval,
    limit: number
  ): Promise<KlineBar[]> {
    const spotId = `${symbol.replace(/USDT$/, '')}-USDT`;
    return this.fetchOkxBarsCommon(spotId, symbol, 'spot', interval, limit, false);
  }

  private async fetchOkxBarsCommon(
    instId: string,
    symbol: string,
    marketType: MarketType,
    interval: KlineInterval,
    targetCount: number,
    isSwap: boolean
  ): Promise<KlineBar[]> {
    const okxRest = configManager.getConfig().collector.okx_rest;
    const barParam = OKX_BAR_MAP[interval];
    const stepMs = INTERVAL_MS_MAP[interval];
    const collected: string[][] = [];
    let afterCursor = '';

    while (collected.length < targetCount) {
      const batchLimit = Math.min(100, targetCount - collected.length);
      const afterPart = afterCursor ? `&after=${afterCursor}` : '';
      const url = `${okxRest}/api/v5/market/candles?instId=${instId}&bar=${barParam}&limit=${batchLimit}${afterPart}`;
      const res = await fetchJson<{ code?: string; data?: string[][] }>(url, undefined, 5500);
      const rows = res.data?.data;
      if (!res.ok || res.data?.code !== '0' || !Array.isArray(rows) || rows.length === 0) {
        break;
      }
      collected.push(...rows);
      const oldestTs = rows[rows.length - 1][0];
      if (!oldestTs || oldestTs === afterCursor || rows.length < batchLimit) {
        break;
      }
      afterCursor = oldestTs;
    }

    return collected.map((r) => {
      const openTime = Number(r[0]);
      const open = Number(r[1]);
      const high = Number(r[2]);
      const low = Number(r[3]);
      const close = Number(r[4]);
      const coinVol = isSwap ? Number(r[6] || 0) : Number(r[5] || 0);
      const quoteVol = Number(r[7] || coinVol * close);
      return {
        symbol,
        market_type: marketType,
        interval,
        open_time: openTime,
        close_time: openTime + stepMs - 1,
        open,
        high,
        low,
        close,
        volume: coinVol,
        quote_volume: quoteVol,
        taker_buy_quote: Number((quoteVol * 0.5).toFixed(2)),
        is_closed: String(r[8] ?? '1') === '1',
      };
    });
  }

  private async fetchBinanceFuturesBars(
    symbol: string,
    interval: KlineInterval,
    limit: number
  ): Promise<KlineBar[]> {
    const fRest = configManager.getConfig().collector.binance_futures_rest;
    const res = await fetchJson<unknown[]>(
      `${fRest}/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${Math.min(500, limit)}`,
      undefined,
      4500
    );
    if (!res.ok || !Array.isArray(res.data)) return [];
    return this.parseBinanceRows(res.data, symbol, 'futures', interval);
  }

  private async fetchSpotVisionBars(
    symbol: string,
    interval: KlineInterval,
    limit: number
  ): Promise<KlineBar[]> {
    const visionRest =
      configManager.getConfig().collector.binance_vision_rest || 'https://data-api.binance.vision';
    const res = await fetchJson<unknown[]>(
      `${visionRest}/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${Math.min(500, limit)}`,
      undefined,
      5500
    );
    if (!res.ok || !Array.isArray(res.data)) return [];
    return this.parseBinanceRows(res.data, symbol, 'spot', interval);
  }

  private parseBinanceRows(
    rows: unknown[],
    symbol: string,
    marketType: MarketType,
    interval: KlineInterval
  ): KlineBar[] {
    const nowMs = Date.now();
    const out: KlineBar[] = [];
    for (const item of rows) {
      if (!Array.isArray(item) || item.length < 11) continue;
      const closeTime = Number(item[6]);
      out.push({
        symbol,
        market_type: marketType,
        interval,
        open_time: Number(item[0]),
        close_time: closeTime,
        open: Number(item[1]),
        high: Number(item[2]),
        low: Number(item[3]),
        close: Number(item[4]),
        volume: Number(item[5]),
        quote_volume: Number(item[7]),
        taker_buy_quote: Number(item[10]),
        is_closed: closeTime <= nowMs,
      });
    }
    return out;
  }

  private async fetchBitgetFuturesBars(
    symbol: string,
    interval: KlineInterval,
    limit: number
  ): Promise<KlineBar[]> {
    const bgRest = configManager.getConfig().collector.bitget_rest;
    const gran = BITGET_FUT_GRANULARITY[interval];
    const stepMs = INTERVAL_MS_MAP[interval];
    const res = await fetchJson<{ code?: string; data?: string[][] }>(
      `${bgRest}/api/v2/mix/market/candles?symbol=${symbol}&productType=USDT-FUTURES&granularity=${gran}&limit=${Math.min(200, limit)}`,
      undefined,
      5000
    );
    const rows = res.data?.data;
    if (!res.ok || res.data?.code !== '00000' || !Array.isArray(rows)) return [];
    return rows.map((r) => {
      const openTime = Number(r[0]);
      const open = Number(r[1]);
      const high = Number(r[2]);
      const low = Number(r[3]);
      const close = Number(r[4]);
      const coinVol = Number(r[5] || 0);
      const quoteVol = Number(r[6] || coinVol * close);
      return {
        symbol,
        market_type: 'futures',
        interval,
        open_time: openTime,
        close_time: openTime + stepMs - 1,
        open,
        high,
        low,
        close,
        volume: coinVol,
        quote_volume: quoteVol,
        taker_buy_quote: Number((quoteVol * 0.5).toFixed(2)),
        is_closed: openTime + stepMs <= Date.now(),
      };
    });
  }
}

export const klineManager = new MultiIntervalKlineManager();
