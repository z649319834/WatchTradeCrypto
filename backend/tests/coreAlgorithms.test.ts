import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeSymbolInput } from '../src/config/configManager.js';
import { stitchLivePriceToBars } from '../src/collector/klineManager.js';
import { PriceOracle } from '../src/collector/priceOracle.js';
import { TradeClusterer, type ClusteredRawPrint } from '../src/collector/tradeClusterer.js';
import { ResonanceDecisionEngine } from '../src/decision/resonanceEngine.js';
import { SymbolOrderbookTracker } from '../src/microstructure/antiSpoofing.js';
import { computeDualCvdAndAbsorption } from '../src/profiler/flowDivergence.js';
import { computeChartSwingSignals } from '../src/profiler/klineSwingSignals.js';
import { computeAdaptiveBinSize, snapToBin } from '../src/profiler/priceBinner.js';
import { analyzeTrendStructure } from '../src/profiler/trendStructure.js';
import { buildPositionProfile } from '../src/profiler/volumeProfile.js';
import { isTransientRecoverableError } from '../src/utils/faultGuard.js';
import type { AggregatedPriceBucket, KlineBar, WhalePositionRecord } from '../src/types/domain.js';

test('normalizeSymbolInput 应正确规范化不同格式的交易对输入', () => {
  assert.equal(normalizeSymbolInput('btcusdt'), 'BTCUSDT');
  assert.equal(normalizeSymbolInput('eth-usdt-swap'), 'ETHUSDT');
  assert.equal(normalizeSymbolInput('sol'), 'SOLUSDT');
  assert.equal(normalizeSymbolInput('DOGE/USDT'), 'DOGEUSDT');
  assert.equal(normalizeSymbolInput('invalid$$$'), '');
});

test('computeAdaptiveBinSize 与 snapToBin 应生成直观阶梯步长', () => {
  const btcBin = computeAdaptiveBinSize(60000, 3000, 50);
  assert.ok([20, 50, 100].includes(btcBin), `unexpected btcBin=${btcBin}`);
  assert.equal(snapToBin(59583.4, 50), 59550);

  const pepeBin = computeAdaptiveBinSize(0.0085, 0.001, 50);
  assert.ok(pepeBin > 0 && pepeBin < 0.001);
});

test('buildPositionProfile 应准确识别 POC 与 70% 价值区 (VAL ~ VAH)', () => {
  const buckets: AggregatedPriceBucket[] = [
    {
      price_bin: 59000,
      bin_size: 100,
      long_open_usd: 1_200_000,
      short_open_usd: 300_000,
      long_close_usd: 100_000,
      short_close_usd: 100_000,
      spot_buy_usd: 200_000,
      spot_sell_usd: 50_000,
      liq_long_usd: 0,
      liq_short_usd: 0,
    },
    {
      price_bin: 59500,
      bin_size: 100,
      long_open_usd: 5_000_000,
      short_open_usd: 4_500_000,
      long_close_usd: 500_000,
      short_close_usd: 500_000,
      spot_buy_usd: 800_000,
      spot_sell_usd: 700_000,
      liq_long_usd: 0,
      liq_short_usd: 0,
    },
    {
      price_bin: 60000,
      bin_size: 100,
      long_open_usd: 400_000,
      short_open_usd: 1_800_000,
      long_close_usd: 100_000,
      short_close_usd: 100_000,
      spot_buy_usd: 80_000,
      spot_sell_usd: 300_000,
      liq_long_usd: 0,
      liq_short_usd: 0,
    },
  ];

  const profile = buildPositionProfile(buckets, 59550, [], 30);
  assert.equal(profile.poc_price, 59500);
  assert.ok(profile.val_price <= profile.poc_price);
  assert.ok(profile.vah_price >= profile.poc_price);
  assert.ok(profile.levels.length >= 2);

  // 验证用户手动自定义步长 (例如指定步长为 500)
  const customProfile = buildPositionProfile(buckets, 59550, [], 30, 500);
  assert.equal(customProfile.bin_size, 500);
  assert.ok(customProfile.levels.every((lv) => lv.price % 500 === 0));
});

test('computeDualCvdAndAbsorption 应识别现货逆势净买入吸筹背离', () => {
  const fBars: KlineBar[] = [];
  const sBars: KlineBar[] = [];
  const baseTs = 1700000000000;

  for (let i = 0; i < 16; i++) {
    const ts = baseTs + i * 3600_000;
    const p = 60000 - i * 40; // 价格小幅震荡回落
    fBars.push({
      symbol: 'BTCUSDT',
      market_type: 'futures',
      interval: '1h',
      open_time: ts,
      close_time: ts + 3599_999,
      open: p + 30,
      high: p + 80,
      low: p - 60,
      close: p,
      volume: 500,
      quote_volume: 30_000_000,
      taker_buy_quote: 11_000_000, // 合约净卖
    });
    sBars.push({
      symbol: 'BTCUSDT',
      market_type: 'spot',
      interval: '1h',
      open_time: ts,
      close_time: ts + 3599_999,
      open: p + 30,
      high: p + 80,
      low: p - 60,
      close: p,
      volume: 200,
      quote_volume: 12_000_000,
      taker_buy_quote: 9_000_000, // 现货显著净买
    });
  }

  const res = computeDualCvdAndAbsorption(fBars, sBars);
  assert.equal(res.divergence_type, 'BULLISH_SPOT_ACCUMULATION');
  assert.ok(res.spot_net_delta > 0);
  assert.ok(res.futures_net_delta < 0);
  assert.ok(res.atr > 0);
});

test('SymbolOrderbookTracker 应准确捕获逼近撤单逃跑的 Spoofing 假墙', () => {
  const tracker = new SymbolOrderbookTracker('BTCUSDT');
  const bids: Array<[number, number]> = [
    [59500, 1.2],
    [59490, 1.0],
    [59480, 1.1],
    [59450, 25.0], // 远大于均值的大额买墙，且处于逼近警戒圈内
  ];
  const asks: Array<[number, number]> = [
    [59510, 1.1],
    [59520, 1.3],
    [59530, 1.0],
  ];

  tracker.updateFromDepthSnapshot(bids, asks, 1);
  // 下一帧价格逼近且大墙未发生真实成交即瞬间撤走 >80%
  const pulledBids: Array<[number, number]> = [
    [59460, 1.2],
    [59450, 0.5], // 25 -> 0.5 瞬间逃跑
    [59440, 1.0],
  ];
  const nextAsks: Array<[number, number]> = [
    [59470, 1.1],
    [59480, 1.2],
  ];
  tracker.updateFromDepthSnapshot(pulledBids, nextAsks, 2);

  const snap = tracker.getMicrostructureSnapshot();
  assert.equal(snap.recent_spoofs.length, 1);
  assert.equal(snap.recent_spoofs[0].status, 'SPOOF_PULLED');
  assert.equal(snap.recent_spoofs[0].price_level, 59450);
});

test('TradeClusterer 应合并 50ms 内同向碎单并统计穿透滑点档位', () => {
  const flushed: ClusteredRawPrint[] = [];
  const clusterer = new TradeClusterer((p) => flushed.push(p));

  clusterer.ingest('futures', 'BTCUSDT', true, 59580, 0.5, 1000, 50);
  clusterer.ingest('futures', 'BTCUSDT', true, 59581, 0.8, 1020, 50);
  clusterer.ingest('futures', 'BTCUSDT', true, 59582.5, 1.2, 1045, 50);
  clusterer.flushExpired(0, true);

  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].tradeCount, 3);
  assert.equal(flushed[0].slippageTicks, 2);
  assert.ok(Math.abs(flushed[0].quantity - 2.5) < 1e-6);
});

test('PriceOracle 应接受正常报价并拦截偏离跨所中位价 >3% 的异常脏数据', () => {
  const oracle = new PriceOracle();
  // 注入模拟跨所中位参考价
  (oracle as any).referenceMedians.set('BTCUSDT', { median: 59580, updatedAt: Date.now() });

  assert.equal(oracle.validateAndUpdatePrice('BTCUSDT', 59595, -1.2), true);
  assert.equal(oracle.getPrice('BTCUSDT'), 59595);

  // 偏离超过 3% 的错误假价格 (如旧版 $69,788) 应被拒绝
  assert.equal(oracle.validateAndUpdatePrice('BTCUSDT', 69788), false);
  assert.equal(oracle.getPrice('BTCUSDT'), 59595);
});

test('computeDualCvdAndAbsorption 应过滤 <3.5% 的微弱现货噪音，避免假背离', () => {
  const fBars: KlineBar[] = [];
  const sBars: KlineBar[] = [];
  const baseTs = 1700000000000;

  for (let i = 0; i < 14; i++) {
    const ts = baseTs + i * 300_000;
    const p = 60000 - i * 15;
    fBars.push({
      symbol: 'BTCUSDT',
      market_type: 'futures',
      interval: '5m',
      open_time: ts,
      close_time: ts + 299_999,
      open: p + 10,
      high: p + 35,
      low: p - 35,
      close: p,
      volume: 100,
      quote_volume: 10_000_000,
      taker_buy_quote: 4_950_000, // 仅 -1% 微弱波动
    });
    sBars.push({
      symbol: 'BTCUSDT',
      market_type: 'spot',
      interval: '5m',
      open_time: ts,
      close_time: ts + 299_999,
      open: p + 10,
      high: p + 35,
      low: p - 35,
      close: p,
      volume: 40,
      quote_volume: 5_000_000,
      taker_buy_quote: 2_520_000, // 仅 +0.8% 微弱净买 (<3.5% 门槛)
    });
  }

  const res = computeDualCvdAndAbsorption(fBars, sBars);
  assert.equal(res.divergence_type, 'NEUTRAL');
});

test('analyzeTrendStructure 与 ResonanceDecisionEngine 应拦截空头破位逆势抄底假多单', () => {
  const downBars: KlineBar[] = [];
  const spotBars: KlineBar[] = [];
  const baseTs = 1700000000000;

  for (let i = 0; i < 40; i++) {
    const ts = baseTs + i * 3600_000;
    const p = 61200 - i * 45; // 61200 -> 59445 持续空头下行跌破 VAL(59700)
    downBars.push({
      symbol: 'BTCUSDT',
      market_type: 'futures',
      interval: '1h',
      open_time: ts,
      close_time: ts + 3599_999,
      open: p + 35,
      high: p + 45,
      low: p - 25,
      close: p,
      volume: 600,
      quote_volume: 36_000_000,
      taker_buy_quote: 14_000_000, // 主动净卖
      is_closed: true,
    });
    spotBars.push({
      symbol: 'BTCUSDT',
      market_type: 'spot',
      interval: '1h',
      open_time: ts,
      close_time: ts + 3599_999,
      open: p + 35,
      high: p + 45,
      low: p - 25,
      close: p,
      volume: 200,
      quote_volume: 12_000_000,
      taker_buy_quote: 4_800_000, // 现货同步净卖
      is_closed: true,
    });
  }

  const currentPrice = 59445;
  const trend = analyzeTrendStructure(downBars, currentPrice);
  assert.equal(trend.regime, 'BEAR_TREND');

  const buckets: AggregatedPriceBucket[] = [
    {
      price_bin: 59700,
      bin_size: 100,
      long_open_usd: 1_500_000,
      short_open_usd: 3_200_000,
      long_close_usd: 400_000,
      short_close_usd: 200_000,
      spot_buy_usd: 200_000,
      spot_sell_usd: 600_000,
      liq_long_usd: 300_000,
      liq_short_usd: 0,
    },
    {
      price_bin: 60100,
      bin_size: 100,
      long_open_usd: 3_000_000,
      short_open_usd: 5_500_000,
      long_close_usd: 500_000,
      short_close_usd: 400_000,
      spot_buy_usd: 500_000,
      spot_sell_usd: 900_000,
      liq_long_usd: 0,
      liq_short_usd: 0,
    },
    {
      price_bin: 60500,
      bin_size: 100,
      long_open_usd: 900_000,
      short_open_usd: 2_600_000,
      long_close_usd: 200_000,
      short_close_usd: 200_000,
      spot_buy_usd: 150_000,
      spot_sell_usd: 450_000,
      liq_long_usd: 0,
      liq_short_usd: 0,
    },
  ];

  const profile = buildPositionProfile(buckets, currentPrice, [], 30);
  const flow = computeDualCvdAndAbsorption(downBars, spotBars);
  const whales: WhalePositionRecord[] = [
    {
      address: '0xwhale_short',
      label: 'SmartShort',
      win_rate: 72,
      symbol: 'BTCUSDT',
      side: 'SHORT',
      leverage: 5,
      position_size: 800,
      position_usd: 48_000_000,
      entry_price: 60600,
      liquidation_price: 72000,
      unrealized_pnl: 920_000,
      latest_action: 'ADD_POS',
      updated_at: Date.now(),
    },
    {
      address: '0xwhale_long',
      label: 'MinorLong',
      win_rate: 55,
      symbol: 'BTCUSDT',
      side: 'LONG',
      leverage: 3,
      position_size: 200,
      position_usd: 12_000_000,
      entry_price: 60200,
      liquidation_price: 45000,
      unrealized_pnl: -150_000,
      latest_action: 'HOLD',
      updated_at: Date.now(),
    },
  ];

  const engine = new ResonanceDecisionEngine();
  const verdict = engine.evaluateHorizon(
    'BTCUSDT',
    'LONG_TERM',
    currentPrice,
    profile,
    flow,
    {
      mid_price: currentPrice,
      vamp_price: currentPrice - 5,
      vamp_bias_bps: -0.8,
      obi_top20: -0.22,
      active_walls: [],
      recent_spoofs: [],
    },
    {
      pattern_type: 'NORMAL',
      confidence: 0,
      interval_regularity: 0,
      lot_clustering: 0,
      dominant_lot_size: 0,
      summary_text: '',
    },
    whales,
    trend,
    undefined,
    { oiChangePct: 0.45, fundingRate: 0.0001 },
    false
  );

  // 空头破位 + 巨鲸 4:1 重仓做空 + 双市场净卖：绝不允许给出逆势抄底 LONG，同时连续 40 根深度超卖瀑布下必须拦截地板追空（WAIT 等反抽）！
  assert.equal(verdict.direction, 'SHORT');
  assert.ok(
    verdict.short_score > verdict.long_score + 20,
    `expected short_score (${verdict.short_score}) >> long_score (${verdict.long_score})`
  );
  assert.equal(verdict.grade, 'WAIT');
});

test('computeChartSwingSignals v4.0 应拦截逆大周期死猫跳假买点，仅在跨周期顺势回踩/挤压共振时触发且零擦除', () => {
  const baseTs = 1700000000000;
  const fBars: KlineBar[] = [];
  const sBars: KlineBar[] = [];
  const bearHtfBars: KlineBar[] = [];
  const bullHtfBars: KlineBar[] = [];

  // 0..34: 波浪上升建立健康多头趋势 (RSI ~56) -> 35..38: 正常回踩 EMA21 -> 39..55: 重新放量上攻 -> 56..89: 回落
  let curPx = 59000;
  for (let i = 0; i < 90; i++) {
    const ts = baseTs + i * 300_000;
    let open = curPx;
    let close = curPx;
    let high = curPx + 20;
    let low = curPx - 20;
    let buyRatio = 0.55;
    let vol = 10_000_000;

    if (i <= 34) {
      const d = i % 2 === 1 ? -18 : 42;
      close = open + d;
      high = Math.max(open, close) + 25;
      low = Math.min(open, close) - 25;
      buyRatio = d > 0 ? 0.58 : 0.46;
    } else if (i <= 38) {
      close = open - 62;
      high = open + 10;
      low = close - 20;
      buyRatio = 0.48;
    } else if (i <= 55) {
      const step = i - 39;
      const d = step === 0 ? 75 : step % 2 === 1 ? -15 : 45;
      close = open + d;
      high = Math.max(open, close) + 12;
      low = Math.min(open, close) - 10;
      buyRatio = step <= 2 ? 0.65 : 0.56;
      vol = step <= 2 ? 18_000_000 : 11_000_000;
    } else {
      close = open - 38;
      high = open + 15;
      low = close - 18;
      buyRatio = 0.39;
      vol = i <= 59 ? 17_000_000 : 10_000_000;
    }
    curPx = close;

    const bar: KlineBar = {
      symbol: 'BTCUSDT',
      market_type: 'futures',
      interval: '5m',
      open_time: ts,
      close_time: ts + 299_999,
      open,
      high,
      low,
      close,
      volume: 160,
      quote_volume: vol,
      taker_buy_quote: vol * buyRatio,
      is_closed: i < 89,
    };
    fBars.push(bar);
    sBars.push({ ...bar, market_type: 'spot', quote_volume: vol * 0.35, taker_buy_quote: vol * 0.35 * buyRatio });
  }

  // 构造两组高周期 1h K 线：一组为健康波浪上升多头趋势 (RSI ~58 < 68)，一组为强空头瀑布主趋势
  let upP = 58500;
  let dnP = 63000;
  for (let h = 0; h < 40; h++) {
    const hTs = baseTs - (25 - h) * 3_600_000;
    const stepUp = h % 2 === 1 ? -28 : 52;
    const prevUp = upP;
    upP += stepUp;
    bullHtfBars.push({
      symbol: 'BTCUSDT',
      market_type: 'futures',
      interval: '1h',
      open_time: hTs,
      close_time: hTs + 3_599_999,
      open: prevUp,
      high: Math.max(prevUp, upP) + 25,
      low: Math.min(prevUp, upP) - 25,
      close: upP,
      volume: 800,
      quote_volume: 48_000_000,
      taker_buy_quote: 28_000_000,
      is_closed: true,
    });
    const stepDn = h % 3 === 1 ? 30 : -75;
    const prevDn = dnP;
    dnP += stepDn;
    bearHtfBars.push({
      symbol: 'BTCUSDT',
      market_type: 'futures',
      interval: '1h',
      open_time: hTs,
      close_time: hTs + 3_599_999,
      open: prevDn,
      high: Math.max(prevDn, dnP) + 25,
      low: Math.min(prevDn, dnP) - 25,
      close: dnP,
      volume: 800,
      quote_volume: 48_000_000,
      taker_buy_quote: 18_000_000,
      is_closed: true,
    });
  }

  const profile = buildPositionProfile([], 60200, [], 30);

  // 1. 当高周期为多头主趋势时，应在回踩企稳处正常识别 LONG 信号
  const alignedSignals = computeChartSwingSignals('BTCUSDT', fBars, sBars, profile, {
    elderHtfBars: bullHtfBars,
    macroHtfBars: bullHtfBars,
  });
  const alignedLongs = alignedSignals.filter((s) => s.direction === 'LONG');
  assert.ok(alignedLongs.length >= 1, '高周期多头同向回踩企稳时应触发 LONG 信号');

  // 2. 当高周期处于强空头瀑布 (bearHtfBars) 时，必须 100% 拦截小周期逆大势死猫跳 LONG 买单！
  const counterSignals = computeChartSwingSignals('BTCUSDT', fBars, sBars, profile, {
    elderHtfBars: bearHtfBars,
    macroHtfBars: bearHtfBars,
  });
  const counterLongs = counterSignals.filter((s) => s.direction === 'LONG');
  assert.equal(counterLongs.length, 0, '高周期强空头控盘下必须严格拦截小周期逆势买单');

  // 3. 逐根前推验证 100% 零未来函数与零事后擦除
  const seenIds = new Map<string, number>();
  for (let len = 35; len <= fBars.length; len++) {
    const stepSigs = computeChartSwingSignals(
      'BTCUSDT',
      fBars.slice(0, len),
      sBars.slice(0, len),
      profile,
      { elderHtfBars: bullHtfBars, macroHtfBars: bullHtfBars }
    );
    for (const s of stepSigs) {
      if (!seenIds.has(s.id)) {
        seenIds.set(s.id, s.trigger_price);
      } else {
        assert.equal(s.trigger_price, seenIds.get(s.id));
      }
    }
    if (seenIds.size <= 10) {
      for (const prevId of seenIds.keys()) {
        assert.ok(
          stepSigs.some((x) => x.id === prevId),
          `历史信号 ${prevId} 在 len=${len} 时绝不允许被擦除或瞬移`
        );
      }
    }
  }
});

test('FaultGuard.isTransientRecoverableError 应准确区分瞬态网络抖动与致命程序错误', () => {
  const epipeErr = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  const resetErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  const fetchErr = new TypeError('fetch failed');
  assert.equal(isTransientRecoverableError(epipeErr), true);
  assert.equal(isTransientRecoverableError(resetErr), true);
  assert.equal(isTransientRecoverableError(fetchErr), true);

  const refErr = new ReferenceError('undefinedVar is not defined');
  const portErr = Object.assign(new Error('listen EADDRINUSE :::8000'), { code: 'EADDRINUSE' });
  assert.equal(isTransientRecoverableError(refErr), false);
  assert.equal(isTransientRecoverableError(portErr), false);
});

test('stitchLivePriceToBars 应将最新实时现价无缝锚定至末根 K 线防止滞后脱节', () => {
  const nowMs = Date.now();
  const alignedOpen = Math.floor(nowMs / 300_000) * 300_000;
  const bars: KlineBar[] = [
    {
      symbol: 'BTCUSDT',
      market_type: 'futures',
      interval: '5m',
      open_time: alignedOpen,
      close_time: alignedOpen + 299_999,
      open: 58900,
      high: 58950,
      low: 58820,
      close: 58880,
      volume: 120,
      quote_volume: 7_000_000,
      taker_buy_quote: 3_200_000,
      is_closed: false,
    },
  ];

  const stitched = stitchLivePriceToBars(bars, 'BTCUSDT', '5m', 58702.82);
  const last = stitched[stitched.length - 1];
  assert.equal(last.close, 58702.82);
  assert.equal(last.low, 58702.82);
  assert.equal(last.high, 58950);
});
