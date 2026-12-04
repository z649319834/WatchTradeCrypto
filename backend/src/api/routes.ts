/**
 * Fastify REST API 路由定义
 * 100% 兼容前端四大业务页面与顶栏全局控制项，并新增主交易所选源控制接口
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { collectorService } from '../collector/marketCollector.js';
import { klineManager } from '../collector/klineManager.js';
import { priceOracle } from '../collector/priceOracle.js';
import { configManager } from '../config/configManager.js';
import { resonanceEngine } from '../decision/resonanceEngine.js';
import { algoFootprintRegistry } from '../microstructure/algoFootprint.js';
import { orderbookRegistry } from '../microstructure/antiSpoofing.js';
import { computeDualCvdAndAbsorption } from '../profiler/flowDivergence.js';
import { computeChartSwingSignals } from '../profiler/klineSwingSignals.js';
import { analyzeTrendStructure } from '../profiler/trendStructure.js';
import { buildPositionProfile } from '../profiler/volumeProfile.js';
import { dbManager } from '../storage/dbManager.js';
import { marketRepo } from '../storage/repositories.js';
import { rollingCleaner } from '../storage/rollingCleaner.js';
import { getFaultRuntimeStats } from '../utils/faultGuard.js';
import type {
  ClusteredTradeEvent,
  HorizonType,
  KlineBar,
  KlineInterval,
  PreferredExchangeMode,
  SignalOutcomeStatus,
  TradingSignalRecord,
} from '../types/domain.js';

type ChartModeParam = 'time' | KlineInterval;

const VALID_CHART_MODES = new Set<string>(['time', '1m', '5m', '15m', '1h', '4h', '1d']);

/**
 * 基于信号发出后的真实 K 线走势，动态回测验证每一条历史信号的实盘表现状态与浮盈亏
 */
function enrichSignalsWithRealOutcome(signals: TradingSignalRecord[]): TradingSignalRecord[] {
  if (!signals.length) return signals;
  const klineCache = new Map<string, KlineBar[]>();
  const getBars = (sym: string, interval: '5m' | '1h') => {
    const k = `${sym}:${interval}`;
    let bars = klineCache.get(k);
    if (!bars) {
      bars = marketRepo.getKlines(sym, interval, 'futures', 240);
      klineCache.set(k, bars);
    }
    return bars;
  };

  return signals.map((sig) => {
    const interval = sig.horizon === 'LONG_TERM' ? '1h' : '5m';
    const bars = getBars(sig.symbol, interval);
    const afterBars = bars.filter((b) => b.close_time >= sig.created_at);
    const curPrice =
      priceOracle.getPrice(sig.symbol) ||
      (bars.length ? Number(bars[bars.length - 1].close) : sig.trigger_price);

    const midEntry = (sig.entry_low + sig.entry_high) / 2.0;
    const isLong = sig.direction === 'LONG';

    let entered =
      isLong
        ? sig.trigger_price <= sig.entry_high * 1.001
        : sig.trigger_price >= sig.entry_low * 0.999;
    let status: SignalOutcomeStatus = entered ? 'IN_PROFIT' : 'PENDING_ENTRY';

    for (const b of afterBars) {
      if (!entered) {
        if (b.low <= sig.entry_high && b.high >= sig.entry_low) {
          entered = true;
        } else {
          continue;
        }
      }
      if (isLong) {
        if (b.low <= sig.stop_loss) {
          status = 'STOPPED_OUT';
          break;
        }
        if (b.high >= sig.take_profit_2) {
          status = 'HIT_TP2';
          break;
        }
        if (b.high >= sig.take_profit_1) {
          status = 'HIT_TP1';
        }
      } else {
        if (b.high >= sig.stop_loss) {
          status = 'STOPPED_OUT';
          break;
        }
        if (b.low <= sig.take_profit_2) {
          status = 'HIT_TP2';
          break;
        }
        if (b.low <= sig.take_profit_1) {
          status = 'HIT_TP1';
        }
      }
    }

    const refEntry = entered ? midEntry : sig.trigger_price;
    let pnlPct = 0;
    if (status === 'STOPPED_OUT') {
      pnlPct = isLong
        ? ((sig.stop_loss - refEntry) / refEntry) * 100
        : ((refEntry - sig.stop_loss) / refEntry) * 100;
    } else if (status === 'HIT_TP2') {
      pnlPct = isLong
        ? ((sig.take_profit_2 - refEntry) / refEntry) * 100
        : ((refEntry - sig.take_profit_2) / refEntry) * 100;
    } else if (entered && curPrice > 0 && refEntry > 0) {
      pnlPct = isLong
        ? ((curPrice - refEntry) / refEntry) * 100
        : ((refEntry - curPrice) / refEntry) * 100;
    }

    return {
      ...sig,
      outcome_status: status,
      outcome_pnl_pct: Number(pnlPct.toFixed(2)),
    };
  });
}

const AddSymbolSchema = z.object({
  symbol: z.string().min(1),
});

const ThresholdSchema = z.object({
  symbol: z.string().default('default'),
  threshold_usdt: z.number().min(1000),
});

const ExchangePreferenceSchema = z.object({
  preferred_exchange: z.enum(['auto', 'binance', 'okx', 'bitget']),
});

export async function registerApiRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/system/status', async () => {
    const symbols = configManager.getSymbols();
    const storageInfo = dbManager.getStorageHealth();
    const sourceSummary = collectorService.getActiveSourceSummary();

    const tickers = [];
    const thresholds: Record<string, number> = {};

    for (const sym of symbols) {
      const price = priceOracle.getPrice(sym);
      const chg = priceOracle.getChange24hPct(sym);
      const rollingChg = priceOracle.getRollingChange24hPct(sym);
      const openUtc8 = priceOracle.getBeijingOpenPrice(sym);
      const oiInfo = collectorService.oiState.get(sym);
      thresholds[sym] = configManager.getLargeTradeThreshold(sym);
      tickers.push({
        symbol: sym,
        price,
        change_24h_pct: chg,
        change_rolling_24h_pct: rollingChg,
        open_utc8_price: openUtc8,
        funding_rate: oiInfo?.fundingRate ?? 0,
        oi_change_pct: oiInfo?.oiChangePct ?? 0,
      });
    }
    thresholds.default = configManager.getLargeTradeThreshold('default');

    return {
      symbols,
      tickers,
      large_trade_thresholds: thresholds,
      connection_mode: collectorService.connectionMode,
      ws_latency_ms: collectorService.wsLatencyMs,
      active_exchange: sourceSummary.primaryExchange,
      preferred_exchange: sourceSummary.preferredExchange,
      active_source_label: sourceSummary.sourceLabel,
      symbol_sources: sourceSummary.symbolSources,
      storage: storageInfo,
      fault_guard: getFaultRuntimeStats(),
    };
  });

  app.post('/api/symbols/add', async (request, reply) => {
    const parsed = AddSymbolSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ detail: '请输入有效的交易对代码，如 SOLUSDT 或 DOGE' });
    }
    try {
      const res = await collectorService.addAndInitializeSymbol(parsed.data.symbol);
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '添加监控币种失败';
      return reply.code(400).send({ detail: msg });
    }
  });

  app.delete<{ Params: { symbol: string } }>('/api/symbols/:symbol', async (request) => {
    const updated = await collectorService.removeMonitoredSymbol(request.params.symbol);
    return { symbols: updated };
  });

  app.post('/api/settings/threshold', async (request, reply) => {
    const parsed = ThresholdSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ detail: '请输入不低于 1000 USDT 的有效大单阈值' });
    }
    const val = configManager.updateLargeTradeThreshold(
      parsed.data.symbol,
      parsed.data.threshold_usdt
    );
    return { symbol: parsed.data.symbol.toUpperCase(), threshold_usdt: val };
  });

  app.post('/api/settings/exchange', async (request, reply) => {
    const parsed = ExchangePreferenceSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ detail: '无效的数据源模式选项' });
    }
    const res = await collectorService.switchPreferredExchange(
      parsed.data.preferred_exchange as PreferredExchangeMode
    );
    return res;
  });

  app.post('/api/storage/purge', async () => {
    const deleted = rollingCleaner.runOnce();
    const storage = dbManager.getStorageHealth();
    return { deleted, storage };
  });

  app.post('/api/storage/backfill', async () => {
    const res = await collectorService.backfillSymbols(configManager.getSymbols(), true);
    return res;
  });

  app.get<{
    Params: { symbol: string };
    Querystring: {
      market_type?: string;
      only_whale?: string;
      only_liquidation?: string;
      min_usd?: string;
    };
  }>('/api/flow/:symbol', async (request) => {
    const sym = request.params.symbol.toUpperCase();
    const marketType = request.query.market_type;
    const onlyWhale = request.query.only_whale === 'true';
    const onlyLiquidation = request.query.only_liquidation === 'true';
    const minUsd = Number(request.query.min_usd || 0);
    const nowMs = Date.now();

    const memTrades = collectorService.liveTrades.filter(
      (t) =>
        t.symbol === sym &&
        (!marketType || marketType === 'all' || t.market_type === marketType) &&
        (!onlyWhale || t.is_whale_trade) &&
        (!onlyLiquidation || t.is_liquidation) &&
        t.quote_volume >= minUsd
    );

    const dbTrades = marketRepo.getSignificantTrades({
      symbol: sym,
      marketType: marketType && marketType !== 'all' ? marketType : null,
      onlyWhale,
      onlyLiquidation,
      minUsd,
      limit: 180,
    });

    const seenIds = new Set<string>();
    const mergedTrades: ClusteredTradeEvent[] = [];
    for (const item of [...memTrades, ...dbTrades]) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        mergedTrades.push(item);
      }
    }
    mergedTrades.sort((a, b) => b.timestamp - a.timestamp);
    const topTrades = mergedTrades.slice(0, 220);

    const f5m = marketRepo.getKlines(sym, '5m', 'futures', 12);
    const f1h = marketRepo.getKlines(sym, '1h', 'futures', 24);
    const buy1h = f5m.reduce((acc, k) => acc + Number(k.taker_buy_quote || 0), 0);
    const tot1h = f5m.reduce((acc, k) => acc + Number(k.quote_volume || 0), 0);
    const sell1h = Math.max(0, tot1h - buy1h);

    const buy24h = f1h.reduce((acc, k) => acc + Number(k.taker_buy_quote || 0), 0);
    const tot24h = f1h.reduce((acc, k) => acc + Number(k.quote_volume || 0), 0);
    const sell24h = Math.max(0, tot24h - buy24h);

    const sig24h = marketRepo.getSignificantTrades({ symbol: sym, limit: 400 });
    const cutoff24h = nowMs - 24 * 3600 * 1000;
    let whaleCnt24h = 0;
    let longLiq24h = 0;
    let shortLiq24h = 0;
    for (const t of sig24h) {
      if (t.timestamp >= cutoff24h) {
        if (t.is_whale_trade) whaleCnt24h += 1;
        if (t.action_type === 'LONG_LIQ') longLiq24h += t.quote_volume;
        if (t.action_type === 'SHORT_LIQ') shortLiq24h += t.quote_volume;
      }
    }

    const micro = orderbookRegistry.getTracker(sym).getMicrostructureSnapshot();
    const oiChg = collectorService.oiState.get(sym)?.oiChangePct ?? 0;
    const algoFp = algoFootprintRegistry.getDetector(sym).analyze(oiChg);
    const curPrice = priceOracle.getPrice(sym) || micro.mid_price || 0;

    return {
      symbol: sym,
      current_price: curPrice,
      summary: {
        buy_1h_usd: Number(buy1h.toFixed(2)),
        sell_1h_usd: Number(sell1h.toFixed(2)),
        net_cvd_1h_usd: Number((buy1h - sell1h).toFixed(2)),
        buy_24h_usd: Number(buy24h.toFixed(2)),
        sell_24h_usd: Number(sell24h.toFixed(2)),
        net_cvd_24h_usd: Number((buy24h - sell24h).toFixed(2)),
        whale_count_24h: whaleCnt24h,
        long_liq_24h_usd: Number(longLiq24h.toFixed(2)),
        short_liq_24h_usd: Number(shortLiq24h.toFixed(2)),
      },
      trades: topTrades,
      microstructure: micro,
      algo_footprint: algoFp,
    };
  });

  app.get<{
    Params: { symbol: string };
    Querystring: { horizon?: string; interval?: string; target_bins?: string; bin_size?: string };
  }>('/api/analysis/:symbol', async (request) => {
    const sym = request.params.symbol.toUpperCase();
    const rawInterval = String(request.query.interval || '').toLowerCase();

    let horizon: HorizonType;
    if (request.query.horizon) {
      horizon =
        String(request.query.horizon).toUpperCase() === 'SHORT_TERM'
          ? 'SHORT_TERM'
          : 'LONG_TERM';
    } else if (['time', '1m', '5m', '15m'].includes(rawInterval)) {
      horizon = 'SHORT_TERM';
    } else {
      horizon = 'LONG_TERM';
    }

    const isLongTerm = horizon === 'LONG_TERM';
    const chartMode: ChartModeParam = VALID_CHART_MODES.has(rawInterval)
      ? (rawInterval as ChartModeParam)
      : isLongTerm
        ? '1h'
        : '5m';

    const klineInterval: KlineInterval = chartMode === 'time' ? '1m' : chartMode;
    const displayLimitByInterval: Record<KlineInterval, number> = {
      '1m': 240,
      '5m': 210,
      '15m': 180,
      '1h': 168,
      '4h': 180,
      '1d': 200,
    };
    const elderHtfMap: Record<KlineInterval, KlineInterval> = {
      '1m': '5m',
      '5m': '15m',
      '15m': '1h',
      '1h': '4h',
      '4h': '1d',
      '1d': '1d',
    };
    const macroHtfMap: Record<KlineInterval, KlineInterval> = {
      '1m': '15m',
      '5m': '1h',
      '15m': '4h',
      '1h': '4h',
      '4h': '1d',
      '1d': '1d',
    };

    const displayLimit = displayLimitByInterval[klineInterval];
    // 多拉取前序预热 K 线供 EMA55 / TTM Squeeze / WaveTrend 充分收敛，展示层截取 displayLimit
    const fetchLimit = Math.min(360, displayLimit + 80);
    const elderInterval = elderHtfMap[klineInterval];
    const macroInterval = macroHtfMap[klineInterval];

    const targetBins = Math.min(90, Math.max(20, Number(request.query.target_bins || 48)));
    const rawCustomBin = Number(request.query.bin_size || 0);
    const customBinSize =
      Number.isFinite(rawCustomBin) && rawCustomBin > 0 ? rawCustomBin : undefined;

    const nowMs = Date.now();
    const liveOraclePx = priceOracle.getPrice(sym);
    const activeEx = collectorService.getExchangeForSymbol(sym);

    const [mainPack, elderPack, macroPack] = await Promise.all([
      klineManager.getFreshKlines({
        symbol: sym,
        interval: klineInterval,
        limit: fetchLimit,
        preferredExchange: activeEx,
        livePrice: liveOraclePx,
      }),
      elderInterval === klineInterval
        ? Promise.resolve(null)
        : klineManager.getFreshKlines({
            symbol: sym,
            interval: elderInterval,
            limit: 120,
            preferredExchange: activeEx,
            livePrice: liveOraclePx,
          }),
      macroInterval === klineInterval || macroInterval === elderInterval
        ? Promise.resolve(null)
        : klineManager.getFreshKlines({
            symbol: sym,
            interval: macroInterval,
            limit: 120,
            preferredExchange: activeEx,
            livePrice: liveOraclePx,
          }),
    ]);

    const fullFKlines = mainPack.futuresBars;
    const fullSKlines = mainPack.spotBars;
    const fKlines = fullFKlines.slice(-displayLimit);
    const sKlines = fullSKlines.slice(-displayLimit);
    const elderHtfBars = elderPack?.futuresBars ?? fullFKlines;
    const macroHtfBars =
      macroInterval === elderInterval
        ? elderHtfBars
        : (macroPack?.futuresBars ?? fullFKlines);

    const curPrice =
      liveOraclePx || (fKlines.length ? Number(fKlines[fKlines.length - 1].close) : 0);

    const cutoff7dMs = nowMs - 7 * 86400 * 1000;
    const sinceMs = isLongTerm ? cutoff7dMs : nowMs - 18 * 3600 * 1000;

    let rawBuckets = marketRepo.queryPriceBuckets(sym, sinceMs);
    if (!rawBuckets.length && !isLongTerm) {
      rawBuckets = marketRepo.queryPriceBuckets(sym, cutoff7dMs);
    }

    const micro = orderbookRegistry.getTracker(sym).getMicrostructureSnapshot();
    const profile = buildPositionProfile(
      rawBuckets,
      curPrice,
      micro.active_walls,
      targetBins,
      customBinSize
    );
    const dualCvd = computeDualCvdAndAbsorption(fKlines, sKlines);
    const whales = marketRepo.getWhalePositions(sym);
    const signals =
      chartMode === 'time'
        ? []
        : computeChartSwingSignals(sym, fullFKlines, fullSKlines, profile, {
            elderHtfBars,
            macroHtfBars,
          });
    const oiSeries = marketRepo.getOiSeries(sym, 80);

    let whaleLongUsd = 0;
    let whaleShortUsd = 0;
    let longWeightedSum = 0;
    let shortWeightedSum = 0;
    for (const w of whales) {
      const usd = Number(w.position_usd || 0);
      const px = Number(w.entry_price || 0);
      if (w.side === 'LONG') {
        whaleLongUsd += usd;
        if (px > 0) longWeightedSum += px * usd;
      } else {
        whaleShortUsd += usd;
        if (px > 0) shortWeightedSum += px * usd;
      }
    }

    const avgWhaleLongPx =
      whaleLongUsd > 0 && longWeightedSum > 0
        ? Number((longWeightedSum / whaleLongUsd).toFixed(4))
        : 0;
    const avgWhaleShortPx =
      whaleShortUsd > 0 && shortWeightedSum > 0
        ? Number((shortWeightedSum / whaleShortUsd).toFixed(4))
        : 0;

    return {
      symbol: sym,
      horizon,
      chart_mode: chartMode,
      interval: klineInterval,
      current_price: curPrice,
      klines: fKlines.map((k) => ({
        time: Math.floor(Number(k.open_time) / 1000),
        open: k.open,
        high: k.high,
        low: k.low,
        close: k.close,
        volume: k.quote_volume,
      })),
      profile,
      dual_cvd: dualCvd,
      oi_series: oiSeries,
      whale_compare: {
        long_total_usd: Number(whaleLongUsd.toFixed(2)),
        short_total_usd: Number(whaleShortUsd.toFixed(2)),
        avg_long_entry: avgWhaleLongPx,
        avg_short_entry: avgWhaleShortPx,
        whale_count: whales.length,
      },
      signals,
    };
  });

  app.get<{
    Querystring: { symbol?: string; address?: string };
  }>('/api/whales', async (request) => {
    const symParam = request.query.symbol;
    const symFilter =
      symParam && symParam.toLowerCase() !== 'all' ? symParam.toUpperCase() : null;
    const positions = marketRepo.getWhalePositions(symFilter);
    const deltas = marketRepo.getWhaleDeltas(symFilter, request.query.address || null, 120);

    const cutoff24h = Date.now() - 24 * 3600 * 1000;
    let longTotal = 0;
    let shortTotal = 0;
    let smartLong = 0;
    let smartShort = 0;

    for (const p of positions) {
      const usd = Number(p.position_usd || 0);
      if (p.side === 'LONG') {
        longTotal += usd;
        if (Number(p.win_rate) >= 0.75) smartLong += usd;
      } else {
        shortTotal += usd;
        if (Number(p.win_rate) >= 0.75) smartShort += usd;
      }
    }

    let netDelta24h = 0;
    let events24h = 0;
    for (const d of deltas) {
      if (Number(d.timestamp) >= cutoff24h) {
        events24h += 1;
        const sign = d.side === 'LONG' ? 1 : -1;
        netDelta24h += Number(d.delta_usd) * sign;
      }
    }

    const smartTot = Math.max(1, smartLong + smartShort);
    return {
      summary: {
        long_total_usd: Number(longTotal.toFixed(2)),
        short_total_usd: Number(shortTotal.toFixed(2)),
        net_delta_24h_usd: Number(netDelta24h.toFixed(2)),
        smart_money_long_pct: Number(((smartLong / smartTot) * 100).toFixed(1)),
        active_whale_count: positions.length,
        delta_events_24h: events24h,
      },
      positions,
      deltas,
    };
  });

  app.get<{
    Querystring: {
      symbol?: string;
      scope?: string;
      grade?: string;
      horizon?: string;
      direction?: string;
    };
  }>('/api/signals/dashboard', async (request) => {
    const sym = String(request.query.symbol || 'BTCUSDT').toUpperCase();
    const scope = String(request.query.scope || 'ALL').toUpperCase();
    const nowMs = Date.now();

    const { futuresBars: f1h, spotBars: s1h } = await klineManager.getFreshKlines({
      symbol: sym,
      interval: '1h',
      limit: 180,
      preferredExchange: collectorService.getExchangeForSymbol(sym),
      livePrice: priceOracle.getPrice(sym),
    });
    const { futuresBars: f5m, spotBars: s5m } = await klineManager.getFreshKlines({
      symbol: sym,
      interval: '5m',
      limit: 200,
      preferredExchange: collectorService.getExchangeForSymbol(sym),
      livePrice: priceOracle.getPrice(sym),
    });

    const curPrice =
      priceOracle.getPrice(sym) ||
      (f5m.length
        ? Number(f5m[f5m.length - 1].close)
        : f1h.length
          ? Number(f1h[f1h.length - 1].close)
          : 0);

    const micro = orderbookRegistry.getTracker(sym).getMicrostructureSnapshot();
    const oiInfo = collectorService.oiState.get(sym);
    const oiChg = oiInfo?.oiChangePct ?? 0;
    const derivCtx = {
      oiChangePct: oiChg,
      fundingRate: oiInfo?.fundingRate ?? 0,
    };
    const algoSt = algoFootprintRegistry.getDetector(sym).analyze(oiChg);
    const whales = marketRepo.getWhalePositions(sym);

    const buckets7d = marketRepo.queryPriceBuckets(sym, nowMs - 7 * 86400 * 1000);
    const bucketsShort = marketRepo.queryPriceBuckets(sym, nowMs - 18 * 3600 * 1000);

    const profLong = buildPositionProfile(buckets7d, curPrice, micro.active_walls, 48);
    const flowLong = computeDualCvdAndAbsorption(f1h, s1h);
    const trendLong = analyzeTrendStructure(f1h, curPrice);
    // GET 查询仅做只读推演展示，不因前端高频轮询重复写入信号库
    const longVerdict = resonanceEngine.evaluateHorizon(
      sym,
      'LONG_TERM',
      curPrice,
      profLong,
      flowLong,
      micro,
      algoSt,
      whales,
      trendLong,
      undefined,
      derivCtx,
      false
    );

    const profShort = buildPositionProfile(
      bucketsShort.length ? bucketsShort : buckets7d,
      curPrice,
      micro.active_walls,
      48
    );
    const flowShort = computeDualCvdAndAbsorption(f5m, s5m);
    const trendShort = analyzeTrendStructure(f5m, curPrice);
    const shortVerdict = resonanceEngine.evaluateHorizon(
      sym,
      'SHORT_TERM',
      curPrice,
      profShort,
      flowShort,
      micro,
      algoSt,
      whales,
      trendShort,
      trendLong,
      derivCtx,
      false
    );

    const rawSignals = marketRepo.getSignals({
      symbol: scope === 'CURRENT' ? sym : null,
      horizon: request.query.horizon || null,
      grade: request.query.grade || null,
      direction: request.query.direction || null,
      limit: 200,
    });
    const signals = enrichSignalsWithRealOutcome(rawSignals);

    return {
      symbol: sym,
      long_term_verdict: longVerdict,
      short_term_verdict: shortVerdict,
      signals,
    };
  });
}
