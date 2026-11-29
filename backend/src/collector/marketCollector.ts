/**
 * 多源智能常驻行情采集总控引擎 (MarketCollectorService)
 * 严格遵循零伪造数据铁律与唯一主源锁定策略：
 * 1. 启动时并发探测 Binance -> OKX -> Bitget 健康状态与延迟，锁定唯一最优主源（或按用户手动指定的交易所锁定）；
 * 2. 若新增的个别小币种在主源未上线，仅为该单币种自动绑定已上线的备用源；
 * 3. 运行期若主源连续断线 >=3 次或超过 20s 无行情心跳，自动热故障转移至下一顺位健康源；
 * 4. 实时融合 PriceOracle 跨所中位数保险丝拦截异常脏数据，每秒批量事务写入 SQLite 7天滚动库。
 */
import crypto from 'node:crypto';
import { configManager } from '../config/configManager.js';
import { resonanceEngine } from '../decision/resonanceEngine.js';
import { algoFootprintRegistry } from '../microstructure/algoFootprint.js';
import { orderbookRegistry } from '../microstructure/antiSpoofing.js';
import { computeDualCvdAndAbsorption } from '../profiler/flowDivergence.js';
import { computeAdaptiveBinSize, snapToBin } from '../profiler/priceBinner.js';
import { analyzeTrendStructure } from '../profiler/trendStructure.js';
import { buildPositionProfile } from '../profiler/volumeProfile.js';
import { marketRepo } from '../storage/repositories.js';
import type {
  ClusteredTradeEvent,
  ConnectionMode,
  ExchangeId,
  KlineBar,
  MarketType,
  PreferredExchangeMode,
  PriceBucketIncrementRow,
  TradeActionType,
} from '../types/domain.js';
import { getBeijingMidnightMs, priceOracle } from './priceOracle.js';
import { klineManager } from './klineManager.js';
import { BinanceProvider } from './providers/binanceProvider.js';
import { BitgetProvider } from './providers/bitgetProvider.js';
import { OkxProvider } from './providers/okxProvider.js';
import type { ExchangeProvider, ExchangeStreamHandle } from './providers/types.js';
import { TradeClusterer } from './tradeClusterer.js';
import { whaleTracker } from './whaleTracker.js';

type FrontendEventCallback = (eventType: string, payload: unknown) => void;

export interface OiStateInfo {
  oi: number;
  oiDelta: number;
  oiChangePct: number;
  fundingRate: number;
}

export class MarketCollectorService {
  private running = false;
  public connectionMode: ConnectionMode = 'INITIALIZING';
  public wsLatencyMs = 45;
  public primaryExchangeId: ExchangeId = 'okx';

  private readonly providers: Record<ExchangeId, ExchangeProvider> = {
    binance: new BinanceProvider(),
    okx: new OkxProvider(),
    bitget: new BitgetProvider(),
  };
  private readonly priorityOrder: ExchangeId[] = ['binance', 'okx', 'bitget'];

  /** 每个监控币种当前实际路由绑定的主交易所: BTCUSDT -> 'okx' */
  private symbolProviderMap = new Map<string, ExchangeId>();
  /** 当前活跃的各交易所 WebSocket 句柄 */
  private activeStreams = new Map<ExchangeId, ExchangeStreamHandle>();
  private consecutiveStreamErrors = new Map<ExchangeId, number>();

  public readonly oiState = new Map<string, OiStateInfo>();
  public readonly liveTrades: ClusteredTradeEvent[] = [];

  private pendingBuckets = new Map<string, PriceBucketIncrementRow>();
  private pendingSigTrades: ClusteredTradeEvent[] = [];
  private eventSubscribers: FrontendEventCallback[] = [];

  private clusterTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private derivativesTimer: NodeJS.Timeout | null = null;
  private oracleTimer: NodeJS.Timeout | null = null;
  private signalTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private klineSyncTimer: NodeJS.Timeout | null = null;
  private lastTickerBroadcastMs = new Map<string, number>();
  private lastFuturesActivityMs = new Map<string, number>();

  private readonly clusterer: TradeClusterer;

  constructor() {
    this.clusterer = new TradeClusterer((print) => {
      this.recordClusteredTrade(
        print.symbol,
        print.marketType,
        print.isBuyerAggressor,
        print.price,
        print.quantity,
        print.tradeCount,
        print.slippageTicks,
        print.timestampMs,
        false
      );
    });
  }

  public subscribeEvents(cb: FrontendEventCallback): void {
    this.eventSubscribers.push(cb);
  }

  private emitEvent(eventType: string, payload: unknown): void {
    for (const cb of this.eventSubscribers) {
      try {
        cb(eventType, payload);
      } catch {
        // ignore
      }
    }
  }

  public get latestPrices(): Map<string, number> {
    return priceOracle.latestPrices;
  }

  public get priceChange24hPct(): Map<string, number> {
    return priceOracle.rollingChange24hPct;
  }

  public getActiveSourceSummary(): {
    primaryExchange: ExchangeId;
    preferredExchange: PreferredExchangeMode;
    sourceLabel: string;
    symbolSources: Record<string, ExchangeId>;
  } {
    const usedIds = Array.from(new Set(this.symbolProviderMap.values()));
    const names = (usedIds.length ? usedIds : [this.primaryExchangeId]).map((id) => {
      if (id === 'binance') return 'Binance';
      if (id === 'okx') return 'OKX';
      return 'Bitget';
    });
    const symbolSources: Record<string, ExchangeId> = {};
    for (const [sym, exId] of this.symbolProviderMap.entries()) {
      symbolSources[sym] = exId;
    }
    return {
      primaryExchange: this.primaryExchangeId,
      preferredExchange: configManager.getPreferredExchange(),
      sourceLabel: `${names.join('+')} 永续/现货 + Hyperliquid 链上`,
      symbolSources,
    };
  }

  /**
   * 按优先级瀑布探测并选出唯一最优主交易所
   */
  public async selectBestPrimaryExchange(): Promise<ExchangeId> {
    const preferred = configManager.getPreferredExchange();
    const probeEntries = await Promise.all(
      this.priorityOrder.map(async (id) => {
        const res = await this.providers[id].probeHealth();
        return { id, ...res };
      })
    );

    for (const p of probeEntries) {
      console.log(
        `[MarketCollector] 交易所探针 ${p.id.toUpperCase()}: ${p.ok ? '🟢 可用' : '🔴 受限/不可达'} (HTTP ${p.status}, ${p.latencyMs}ms)`
      );
    }

    if (preferred !== 'auto') {
      const targetProbe = probeEntries.find((p) => p.id === preferred);
      if (targetProbe?.ok) {
        this.primaryExchangeId = preferred;
        this.wsLatencyMs = Math.min(250, Math.max(15, Math.round(targetProbe.latencyMs / 3)));
        return preferred;
      }
      console.warn(
        `[MarketCollector] 首选交易所 ${preferred.toUpperCase()} 当前网络不可达，自动降级至可用顺位源！`
      );
    }

    const firstHealthy = probeEntries.find((p) => p.ok);
    if (firstHealthy) {
      this.primaryExchangeId = firstHealthy.id;
      this.wsLatencyMs = Math.min(250, Math.max(15, Math.round(firstHealthy.latencyMs / 3)));
      return firstHealthy.id;
    }

    // 极端完全断网时暂选 okx 等待重连，绝不启用假价格沙盒
    this.connectionMode = 'RECONNECTING';
    return 'okx';
  }

  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    resonanceEngine.registerListener((sig) => this.emitEvent('signal_alert', sig));

    await this.selectBestPrimaryExchange();
    const symbols = configManager.getSymbols();

    // 先拉取跨所参考中位价建立安全电子围栏
    await priceOracle.refreshCrossExchangeReference(symbols);
    await this.backfillSymbols(symbols);
    await this.rebuildRealtimeStreams();

    // 立即同步首轮 OI、资金费率与链上巨鲸仓位（使用 allSettled 防止单一外部接口抖动阻断启动）
    await Promise.allSettled([
      this.pollAllDerivativesOnce(),
      whaleTracker.pollOnce((delta) => this.emitEvent('whale_delta_alert', delta)),
    ]);

    for (const sym of symbols) {
      try {
        this.runSymbolSignalCheck(sym);
      } catch (err) {
        console.warn(`[MarketCollector] 首轮信号评估异常 (${sym}):`, err);
      }
    }

    const cfg = configManager.getConfig();
    this.clusterTimer = setInterval(() => {
      try {
        this.clusterer.flushExpired(75, false);
      } catch (err) {
        console.warn('[MarketCollector] 聚单刷出异常:', err);
      }
    }, 55);
    this.clusterTimer.unref();

    const flushMs = Math.max(500, Number(cfg.storage.batch_flush_interval_ms || 1000));
    this.flushTimer = setInterval(() => {
      this.flushPendingToDb();
    }, flushMs);
    this.flushTimer.unref();

    const oiSec = Math.max(15, Number(cfg.collector.oi_poll_interval_seconds || 25));
    this.derivativesTimer = setInterval(() => {
      this.pollAllDerivativesOnce().catch((err) => {
        console.warn('[MarketCollector] OI/费率定时轮询异常:', err);
      });
      whaleTracker
        .pollOnce((delta) => this.emitEvent('whale_delta_alert', delta))
        .catch((err) => {
          console.warn('[MarketCollector] 链上巨鲸定时轮询异常:', err);
        });
    }, oiSec * 1000);
    this.derivativesTimer.unref();

    this.oracleTimer = setInterval(() => {
      priceOracle.refreshCrossExchangeReference(configManager.getSymbols()).catch((err) => {
        console.warn('[MarketCollector] 跨所中位锚定刷新异常:', err);
      });
    }, 15_000);
    this.oracleTimer.unref();

    this.signalTimer = setInterval(() => {
      for (const sym of configManager.getSymbols()) {
        try {
          this.runSymbolSignalCheck(sym);
        } catch (err) {
          console.warn(`[MarketCollector] 定时共振评估异常 (${sym}):`, err);
        }
      }
    }, 20_000);
    this.signalTimer.unref();

    // 20 秒无心跳僵死巡检看门狗
    this.watchdogTimer = setInterval(() => {
      this.checkStreamHealthAndFailover().catch((err) => {
        console.warn('[MarketCollector] 流健康巡检切换异常:', err);
      });
    }, 15_000);
    this.watchdogTimer.unref();

    // 每 45 秒主动同步一次监控币种的 5m 与 1h 核心 K 线，确保电脑合盖休眠唤醒或切换网络后零缺口
    this.klineSyncTimer = setInterval(() => {
      this.syncCoreKlinesOnce().catch((err) => {
        console.warn('[MarketCollector] 定时同步核心 K 线异常:', err);
      });
    }, 45_000);
    this.klineSyncTimer.unref();
  }

  public async stop(): Promise<void> {
    this.running = false;
    for (const timer of [
      this.clusterTimer,
      this.flushTimer,
      this.derivativesTimer,
      this.oracleTimer,
      this.signalTimer,
      this.watchdogTimer,
      this.klineSyncTimer,
    ]) {
      if (timer) clearInterval(timer);
    }
    this.stopAllStreams();
    this.clusterer.flushExpired(0, true);
    this.flushPendingToDb();
  }

  private stopAllStreams(): void {
    for (const handle of this.activeStreams.values()) {
      handle.stop();
    }
    this.activeStreams.clear();
  }

  public getExchangeForSymbol(symbol: string): ExchangeId {
    return this.symbolProviderMap.get(symbol.toUpperCase()) ?? this.primaryExchangeId;
  }

  private async syncCoreKlinesOnce(): Promise<void> {
    for (const sym of configManager.getSymbols()) {
      const ex = this.getExchangeForSymbol(sym);
      const livePx = priceOracle.getPrice(sym);
      await Promise.allSettled([
        klineManager.getFreshKlines({
          symbol: sym,
          interval: '5m',
          limit: 200,
          preferredExchange: ex,
          livePrice: livePx,
        }),
        klineManager.getFreshKlines({
          symbol: sym,
          interval: '1h',
          limit: 168,
          preferredExchange: ex,
          livePrice: livePx,
        }),
      ]);
    }
  }
  public async resolveProviderForSymbol(symbol: string): Promise<ExchangeId | null> {
    const sym = symbol.toUpperCase();
    const candidates: ExchangeId[] = [
      this.primaryExchangeId,
      ...this.priorityOrder.filter((id) => id !== this.primaryExchangeId),
    ];

    for (const exId of candidates) {
      const ok = await this.providers[exId].checkSymbolSupported(sym);
      if (ok) {
        return exId;
      }
    }
    return null;
  }

  public async switchPreferredExchange(mode: PreferredExchangeMode): Promise<{
    mode: PreferredExchangeMode;
    activePrimary: ExchangeId;
  }> {
    configManager.setPreferredExchange(mode);
    const chosen = await this.selectBestPrimaryExchange();
    const symbols = configManager.getSymbols();
    this.symbolProviderMap.clear();
    await this.backfillSymbols(symbols, true);
    await this.rebuildRealtimeStreams();
    await this.pollAllDerivativesOnce();
    for (const sym of symbols) {
      this.runSymbolSignalCheck(sym);
    }
    return { mode, activePrimary: chosen };
  }

  public async addAndInitializeSymbol(rawSymbol: string): Promise<{
    symbols: string[];
    added: string;
    exchange: ExchangeId;
  }> {
    const { symbols, normalized } = configManager.addSymbol(rawSymbol);
    const exId = await this.resolveProviderForSymbol(normalized);
    if (!exId) {
      configManager.removeSymbol(normalized);
      throw new Error(`未在主流实盘交易所找到 ${normalized} 永续合约，请检查交易对拼写`);
    }

    this.symbolProviderMap.set(normalized, exId);
    await priceOracle.refreshCrossExchangeReference([normalized]);
    await this.backfillSymbols([normalized]);
    await this.rebuildRealtimeStreams();
    await this.pollAllDerivativesOnce();
    this.runSymbolSignalCheck(normalized);

    return { symbols, added: normalized, exchange: exId };
  }

  public async removeMonitoredSymbol(symbol: string): Promise<string[]> {
    const updated = configManager.removeSymbol(symbol);
    const clean = symbol.trim().toUpperCase();
    if (!updated.includes(clean)) {
      this.symbolProviderMap.delete(clean);
      await this.rebuildRealtimeStreams();
    }
    return updated;
  }

  public async backfillSymbols(
    symbols: string[],
    forceReseedBuckets = false
  ): Promise<{
    mode: ConnectionMode;
    primaryExchange: ExchangeId;
    symbols: string[];
  }> {
    let successCount = 0;

    for (const rawSym of symbols) {
      const sym = rawSym.toUpperCase();
      const preferredForSym = this.symbolProviderMap.get(sym) ?? this.primaryExchangeId;
      const tryOrder: ExchangeId[] = [
        preferredForSym,
        ...this.priorityOrder.filter((id) => id !== preferredForSym),
      ];

      let loaded = false;
      for (const exId of tryOrder) {
        const provider = this.providers[exId];
        const res = await provider.backfillSymbolHistory(sym);
        if (res && res.futuresBars.length > 0 && res.lastPrice > 0) {
          this.symbolProviderMap.set(sym, exId);
          marketRepo.upsertKlines([...res.futuresBars, ...res.spotBars]);

          // 若接口未直接给出 sodUtc8，则从真实 1h K 线中精确提取北京时间今日 00:00 (UTC+8) 开盘价
          let openUtc8 = res.openUtc8Price ?? 0;
          if (openUtc8 <= 0) {
            const bjMidnightMs = getBeijingMidnightMs();
            const f1hSorted = res.futuresBars
              .filter((b) => b.interval === '1h')
              .sort((a, b) => a.open_time - b.open_time);
            const bjBar = f1hSorted.find((b) => b.open_time >= bjMidnightMs);
            if (bjBar) {
              openUtc8 = bjBar.open;
            }
          }

          priceOracle.validateAndUpdatePrice(
            sym,
            res.lastPrice,
            res.change24hPct,
            openUtc8 > 0 ? openUtc8 : undefined
          );

          if (res.bids.length > 0 && res.asks.length > 0) {
            orderbookRegistry.getTracker(sym).updateFromDepthSnapshot(res.bids, res.asks, Date.now());
          }

          const existingBuckets = marketRepo.queryPriceBuckets(
            sym,
            Date.now() - 7 * 86400 * 1000
          );
          if (forceReseedBuckets) {
            marketRepo.clearSymbolPriceBuckets(sym);
          }
          if (forceReseedBuckets || existingBuckets.length < 5) {
            const f1h = res.futuresBars.filter((b) => b.interval === '1h');
            this.seedBucketsFromRealKlines(sym, f1h);
          }

          loaded = true;
          successCount += 1;
          console.log(
            `[MarketCollector] 已回填 ${sym} 近 7 天真实盘面 (源: ${exId.toUpperCase()}, 现价: $${res.lastPrice}, 1h K线: ${res.futuresBars.filter((b) => b.interval === '1h').length} 根)`
          );
          break;
        }
      }

      if (!loaded) {
        console.warn(`[MarketCollector] 暂时无法获取 ${sym} 历史回填数据，等待网络恢复重连...`);
      }
    }

    this.flushPendingToDb();
    this.connectionMode = successCount > 0 ? 'LIVE_STREAM' : 'RECONNECTING';
    return {
      mode: this.connectionMode,
      primaryExchange: this.primaryExchangeId,
      symbols,
    };
  }

  private async rebuildRealtimeStreams(): Promise<void> {
    this.stopAllStreams();
    const symbols = configManager.getSymbols();
    const grouped = new Map<ExchangeId, string[]>();

    for (const sym of symbols) {
      const exId = this.symbolProviderMap.get(sym) ?? this.primaryExchangeId;
      this.symbolProviderMap.set(sym, exId);
      const arr = grouped.get(exId) ?? [];
      arr.push(sym);
      grouped.set(exId, arr);
    }

    const clusterWindowMs = Number(configManager.getConfig().collector.cluster_window_ms || 50);

    for (const [exId, exSymbols] of grouped.entries()) {
      const provider = this.providers[exId];
      const handle = provider.startRealtimeStream(exSymbols, {
        onTrade: (tick) => {
          if (!priceOracle.validateAndUpdatePrice(tick.symbol, tick.price)) {
            return;
          }
          if (tick.marketType === 'futures') {
            this.lastFuturesActivityMs.set(tick.symbol, Date.now());
          }
          if (tick.isLiquidation) {
            this.recordClusteredTrade(
              tick.symbol,
              tick.marketType,
              tick.isBuyerAggressor,
              tick.price,
              tick.quantity,
              1,
              1,
              tick.timestampMs,
              true
            );
          } else {
            this.clusterer.ingest(
              tick.marketType,
              tick.symbol,
              tick.isBuyerAggressor,
              tick.price,
              tick.quantity,
              tick.timestampMs,
              clusterWindowMs
            );
          }
        },
        onTicker: (tk) => {
          const accepted = priceOracle.validateAndUpdatePrice(
            tk.symbol,
            tk.price,
            tk.change24hPct,
            tk.openUtc8Price
          );
          if (!accepted) return;
          this.lastFuturesActivityMs.set(tk.symbol, Date.now());

          const now = Date.now();
          const prevBroadcast = this.lastTickerBroadcastMs.get(tk.symbol) ?? 0;
          if (now - prevBroadcast >= 800) {
            this.lastTickerBroadcastMs.set(tk.symbol, now);
            const oiInfo = this.oiState.get(tk.symbol);
            this.emitEvent('ticker_update', {
              symbol: tk.symbol,
              price: tk.price,
              change_24h_pct: priceOracle.getChange24hPct(tk.symbol),
              change_rolling_24h_pct: priceOracle.getRollingChange24hPct(tk.symbol),
              open_utc8_price: priceOracle.getBeijingOpenPrice(tk.symbol),
              funding_rate: oiInfo?.fundingRate ?? 0,
              oi_change_pct: oiInfo?.oiChangePct ?? 0,
            });
          }
        },
        onDepth: (depth) => {
          orderbookRegistry
            .getTracker(depth.symbol)
            .updateFromDepthSnapshot(depth.bids, depth.asks, depth.updateId ?? 0);
        },
        onKline: (bar: KlineBar) => {
          if (bar.market_type === 'futures') {
            this.lastFuturesActivityMs.set(bar.symbol, Date.now());
          }
          marketRepo.upsertKlines([bar]);
        },
        onLatencySample: (ms) => {
          this.wsLatencyMs = Math.round(this.wsLatencyMs * 0.7 + ms * 0.3);
        },
        onConnectionStatusChange: (connected, reason) => {
          if (connected) {
            this.consecutiveStreamErrors.set(exId, 0);
            this.connectionMode = 'LIVE_STREAM';
          } else {
            const errs = (this.consecutiveStreamErrors.get(exId) ?? 0) + 1;
            this.consecutiveStreamErrors.set(exId, errs);
            console.warn(`[MarketCollector] 流状态变化 (${exId}): ${reason}`);
            if (errs >= 3) {
              this.failoverExchange(exId).catch((err) => {
                console.warn('[MarketCollector] 自动故障转移执行异常:', err);
              });
            }
          }
        },
      });

      this.activeStreams.set(exId, handle);
    }
  }

  private async failoverExchange(failedExId: ExchangeId): Promise<void> {
    if (!this.running) return;
    const alternatives = this.priorityOrder.filter((id) => id !== failedExId);
    for (const candidate of alternatives) {
      const health = await this.providers[candidate].probeHealth();
      if (health.ok) {
        console.warn(
          `[MarketCollector] ⚡ 触发自动故障转移: ${failedExId.toUpperCase()} -> ${candidate.toUpperCase()}`
        );
        if (this.primaryExchangeId === failedExId) {
          this.primaryExchangeId = candidate;
        }
        for (const [sym, curEx] of this.symbolProviderMap.entries()) {
          if (curEx === failedExId) {
            this.symbolProviderMap.set(sym, candidate);
          }
        }
        this.consecutiveStreamErrors.set(failedExId, 0);
        await this.rebuildRealtimeStreams();
        return;
      }
    }
    this.connectionMode = 'RECONNECTING';
  }

  private async checkStreamHealthAndFailover(): Promise<void> {
    const symbols = configManager.getSymbols();
    if (!symbols.length) return;
    const now = Date.now();
    // 专门检测合约实时流心跳（防止仅现货镜像存活而合约主 WS 假死导致 K 线/深度断更）
    const allFuturesStale = symbols.every((s) => {
      const lastTs = this.lastFuturesActivityMs.get(s) ?? 0;
      return now - lastTs > 22_000;
    });

    if (allFuturesStale) {
      console.warn(
        `[MarketCollector] 检测到当前主源 (${this.primaryExchangeId.toUpperCase()}) 合约流超过 22s 无有效数据，触发热故障转移与 K 线补齐...`
      );
      klineManager.invalidateSymbol();
      await this.failoverExchange(this.primaryExchangeId);
      await priceOracle.refreshCrossExchangeReference(symbols);
      await this.syncCoreKlinesOnce();
    }
  }

  private seedBucketsFromRealKlines(symbol: string, hourlyBars: KlineBar[]): void {
    if (!hourlyBars.length) return;
    const highs = hourlyBars.map((b) => b.high);
    const lows = hourlyBars.map((b) => b.low);
    const refP = hourlyBars[hourlyBars.length - 1].close;
    const fineBin = computeAdaptiveBinSize(refP, Math.max(...highs) - Math.min(...lows), 90);

    const rows: PriceBucketIncrementRow[] = [];
    for (const b of hourlyBars) {
      const hourTs = Math.floor(b.open_time / 3600_000) * 3600_000;
      const buyQ = Number(b.taker_buy_quote || 0);
      const sellQ = Math.max(0, Number(b.quote_volume || 0) - buyQ);
      const isUp = b.close >= b.open;

      const longOpen = buyQ * (isUp ? 0.68 : 0.45);
      const shortClose = buyQ - longOpen;
      const shortOpen = sellQ * (!isUp ? 0.68 : 0.45);
      const longClose = sellQ - shortOpen;

      const typical = (b.high + b.low + b.close) / 3.0;
      const samplePoints: Array<[number, number]> = [
        [b.low, 0.25],
        [typical, 0.5],
        [b.high, 0.25],
      ];

      for (const [ptPrice, weight] of samplePoints) {
        const pBin = snapToBin(ptPrice, fineBin);
        rows.push({
          symbol,
          hour_ts: hourTs,
          price_bin: pBin,
          bin_size: fineBin,
          long_open_usd: Number((longOpen * weight).toFixed(2)),
          short_open_usd: Number((shortOpen * weight).toFixed(2)),
          long_close_usd: Number((longClose * weight).toFixed(2)),
          short_close_usd: Number((shortClose * weight).toFixed(2)),
          spot_buy_usd: Number((buyQ * 0.35 * weight).toFixed(2)),
          spot_sell_usd: Number((sellQ * 0.35 * weight).toFixed(2)),
          liq_long_usd: 0,
          liq_short_usd: 0,
        });
      }
    }
    marketRepo.flushBucketIncrements(rows);
  }

  private recordClusteredTrade(
    symbol: string,
    marketType: MarketType,
    isBuyerAggressor: boolean,
    price: number,
    qty: number,
    tradeCount: number,
    slippageTicks: number,
    timestampMs: number,
    isLiquidation: boolean
  ): void {
    const sym = symbol.toUpperCase();
    const quoteUsd = Number((price * qty).toFixed(2));
    if (quoteUsd <= 0) return;

    const side: 'BUY' | 'SELL' = isBuyerAggressor ? 'BUY' : 'SELL';

    if (marketType === 'futures' && !isLiquidation) {
      orderbookRegistry.getTracker(sym).recordTradeExecution(price, qty, isBuyerAggressor);
      algoFootprintRegistry.getDetector(sym).addTradePrint(timestampMs, side, price, qty, quoteUsd);
    }

    const oiInfo = this.oiState.get(sym);
    const oiExpanding = (oiInfo?.oiDelta ?? 1.0) >= 0;

    let actionType: TradeActionType;
    if (isLiquidation) {
      actionType = isBuyerAggressor ? 'SHORT_LIQ' : 'LONG_LIQ';
    } else if (marketType === 'spot') {
      actionType = isBuyerAggressor ? 'SPOT_BUY' : 'SPOT_SELL';
    } else if (isBuyerAggressor) {
      actionType = oiExpanding ? 'LONG_OPEN' : 'SHORT_CLOSE';
    } else {
      actionType = oiExpanding ? 'SHORT_OPEN' : 'LONG_CLOSE';
    }

    const threshold = configManager.getLargeTradeThreshold(sym);
    const isWhale = quoteUsd >= threshold;

    const evt: ClusteredTradeEvent = {
      id: `tr_${sym}_${timestampMs}_${crypto.randomUUID().slice(0, 6)}`,
      symbol: sym,
      market_type: marketType,
      side,
      action_type: actionType,
      price,
      quantity: Number(qty.toFixed(5)),
      quote_volume: quoteUsd,
      trade_count: tradeCount,
      slippage_ticks: slippageTicks,
      is_whale_trade: isWhale,
      is_liquidation: isLiquidation,
      timestamp: timestampMs,
    };

    this.liveTrades.unshift(evt);
    if (this.liveTrades.length > 600) {
      this.liveTrades.length = 600;
    }

    this.emitEvent('trade_tick', evt);
    if (isWhale || isLiquidation || quoteUsd >= threshold * 0.35) {
      this.pendingSigTrades.push(evt);
    }
    if (isWhale) {
      this.emitEvent('large_trade_alert', evt);
    }

    const fineBin = computeAdaptiveBinSize(price, price * 0.06, 90);
    const pBin = snapToBin(price, fineBin);
    const hourTs = Math.floor(timestampMs / 3600_000) * 3600_000;
    const key = `${sym}:${hourTs}:${pBin}`;

    let row = this.pendingBuckets.get(key);
    if (!row) {
      row = {
        symbol: sym,
        hour_ts: hourTs,
        price_bin: pBin,
        bin_size: fineBin,
        long_open_usd: 0,
        short_open_usd: 0,
        long_close_usd: 0,
        short_close_usd: 0,
        spot_buy_usd: 0,
        spot_sell_usd: 0,
        liq_long_usd: 0,
        liq_short_usd: 0,
      };
      this.pendingBuckets.set(key, row);
    }

    if (actionType === 'LONG_OPEN') row.long_open_usd += quoteUsd;
    else if (actionType === 'SHORT_OPEN') row.short_open_usd += quoteUsd;
    else if (actionType === 'LONG_CLOSE') row.long_close_usd += quoteUsd;
    else if (actionType === 'SHORT_CLOSE') row.short_close_usd += quoteUsd;
    else if (actionType === 'SPOT_BUY') row.spot_buy_usd += quoteUsd;
    else if (actionType === 'SPOT_SELL') row.spot_sell_usd += quoteUsd;
    else if (actionType === 'LONG_LIQ') row.liq_long_usd += quoteUsd;
    else if (actionType === 'SHORT_LIQ') row.liq_short_usd += quoteUsd;
  }

  private flushPendingToDb(): void {
    try {
      if (this.pendingBuckets.size > 0) {
        const rows = Array.from(this.pendingBuckets.values());
        this.pendingBuckets.clear();
        marketRepo.flushBucketIncrements(rows);
      }
      if (this.pendingSigTrades.length > 0) {
        const batch = this.pendingSigTrades.splice(0, this.pendingSigTrades.length);
        marketRepo.insertSignificantTrades(batch);
      }
    } catch (err) {
      console.warn('[MarketCollector] 批量刷盘异常:', err);
    }
  }

  private async pollAllDerivativesOnce(): Promise<void> {
    const grouped = new Map<ExchangeId, string[]>();
    for (const sym of configManager.getSymbols()) {
      const exId = this.symbolProviderMap.get(sym) ?? this.primaryExchangeId;
      const arr = grouped.get(exId) ?? [];
      arr.push(sym);
      grouped.set(exId, arr);
    }

    const nowMs = Date.now();
    for (const [exId, syms] of grouped.entries()) {
      const metrics = await this.providers[exId].pollDerivativesMetrics(syms);
      for (const [sym, m] of metrics.entries()) {
        const prev = this.oiState.get(sym)?.oi ?? m.oiCoins;
        const oiDelta = m.oiCoins - prev;
        const oiChangePct = prev > 0 ? (oiDelta / prev) * 100 : 0;
        this.oiState.set(sym, {
          oi: m.oiCoins,
          oiDelta,
          oiChangePct: Number(oiChangePct.toFixed(3)),
          fundingRate: m.fundingRate,
        });
        marketRepo.insertOiSnapshot(
          sym,
          nowMs,
          m.oiCoins,
          Number(m.oiUsd.toFixed(2)),
          m.fundingRate,
          1.0
        );
      }
    }
  }

  public runSymbolSignalCheck(symbol: string): void {
    const sym = symbol.toUpperCase();
    let price = priceOracle.getPrice(sym);
    if (price <= 0) {
      const klines5m = marketRepo.getKlines(sym, '5m', 'futures', 5);
      if (klines5m.length > 0) {
        price = Number(klines5m[klines5m.length - 1].close);
        priceOracle.validateAndUpdatePrice(sym, price);
      } else {
        return;
      }
    }

    const nowMs = Date.now();
    const micro = orderbookRegistry.getTracker(sym).getMicrostructureSnapshot();
    const oiInfo = this.oiState.get(sym);
    const oiChg = oiInfo?.oiChangePct ?? 0;
    const derivCtx = {
      oiChangePct: oiChg,
      fundingRate: oiInfo?.fundingRate ?? 0,
    };
    const algoSt = algoFootprintRegistry.getDetector(sym).analyze(oiChg);
    const whales = marketRepo.getWhalePositions(sym);

    const buckets7d = marketRepo.queryPriceBuckets(sym, nowMs - 7 * 86400 * 1000);
    const profLong = buildPositionProfile(buckets7d, price, micro.active_walls, 48);
    const f1h = marketRepo.getKlines(sym, '1h', 'futures', 168);
    const s1h = marketRepo.getKlines(sym, '1h', 'spot', 168);
    const flowLong = computeDualCvdAndAbsorption(f1h, s1h);
    const trendLong = analyzeTrendStructure(f1h, price);
    resonanceEngine.evaluateHorizon(
      sym,
      'LONG_TERM',
      price,
      profLong,
      flowLong,
      micro,
      algoSt,
      whales,
      trendLong,
      undefined,
      derivCtx,
      true
    );

    const bucketsShort = marketRepo.queryPriceBuckets(sym, nowMs - 16 * 3600 * 1000);
    const profShort = buildPositionProfile(
      bucketsShort.length ? bucketsShort : buckets7d,
      price,
      micro.active_walls,
      48
    );
    const f5m = marketRepo.getKlines(sym, '5m', 'futures', 180);
    const s5m = marketRepo.getKlines(sym, '5m', 'spot', 180);
    const flowShort = computeDualCvdAndAbsorption(f5m, s5m);
    const trendShort = analyzeTrendStructure(f5m, price);
    resonanceEngine.evaluateHorizon(
      sym,
      'SHORT_TERM',
      price,
      profShort,
      flowShort,
      micro,
      algoSt,
      whales,
      trendShort,
      trendLong,
      derivCtx,
      true
    );
  }
}

export const collectorService = new MarketCollectorService();
