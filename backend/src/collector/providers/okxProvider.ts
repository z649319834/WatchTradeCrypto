/**
 * OKX V5 全功能公开实时行情适配器 (无需 API Key · 本机无代理直连主力源)
 * 关键精度细节：
 * 1. 自动同步 /api/v5/public/instruments?instType=SWAP 的合约面值 (ctVal，如 BTC=0.01、ETH=0.1)，
 *    将逐笔成交、盘口深度与强平单中的合约张数精确换算为真实币本位数量 (Coin Qty)；
 * 2. 分页回填完整 7 天 (168 根 1H) 与 240 根 5m 永续合约 K 线，并结合 /api/v5/rubik/stat/taker-volume
 *    还原真实机构主动买卖成交比例；
 * 3. 现货历史 K 线优先融合 Binance Vision 原生精确 taker_buy_quote，实时流订阅 OKX 合约+现货双通道。
 */
import WebSocket from 'ws';
import { configManager } from '../../config/configManager.js';
import type { KlineBar } from '../../types/domain.js';
import { createOutboundWebSocket, fetchJson } from '../httpClient.js';
import { fetchBinanceVisionSpotBars } from './binanceProvider.js';
import type {
  DerivativesMetric,
  ExchangeProvider,
  ExchangeStreamHandle,
  StreamEventHandlers,
  SymbolBackfillResult,
} from './types.js';

function toOkxSwapInstId(symbol: string): string {
  const base = symbol.toUpperCase().replace(/USDT$/, '');
  return `${base}-USDT-SWAP`;
}

function toOkxSpotInstId(symbol: string): string {
  const base = symbol.toUpperCase().replace(/USDT$/, '');
  return `${base}-USDT`;
}

function fromOkxInstId(instId: string): string {
  const parts = instId.toUpperCase().split('-');
  if (parts.length >= 2) {
    return `${parts[0]}${parts[1]}`;
  }
  return instId.toUpperCase();
}

export class OkxProvider implements ExchangeProvider {
  public readonly id = 'okx' as const;
  public readonly displayName = 'OKX 欧易 (永续SWAP+现货)';

  /** SWAP 合约面值缓存: BTC-USDT-SWAP -> 0.01 (每张代表多少颗币) */
  private ctValMap = new Map<string, number>();
  private instrumentsLoadedAt = 0;

  private async ensureSwapInstruments(): Promise<void> {
    if (this.ctValMap.size > 0 && Date.now() - this.instrumentsLoadedAt < 3600_000) {
      return;
    }
    const okxRest = configManager.getConfig().collector.okx_rest;
    const res = await fetchJson<{
      code?: string;
      data?: Array<{ instId?: string; ctVal?: string; ctMult?: string }>;
    }>(`${okxRest}/api/v5/public/instruments?instType=SWAP`, undefined, 7000);

    if (res.ok && Array.isArray(res.data?.data)) {
      for (const item of res.data.data) {
        if (item.instId) {
          const val = Number(item.ctVal || 1) * Number(item.ctMult || 1);
          if (val > 0) {
            this.ctValMap.set(item.instId.toUpperCase(), val);
          }
        }
      }
      this.instrumentsLoadedAt = Date.now();
    }
  }

  private getSwapCtVal(swapInstId: string): number {
    return this.ctValMap.get(swapInstId.toUpperCase()) ?? 1;
  }

  public async probeHealth(): Promise<{ ok: boolean; latencyMs: number; status: number }> {
    const okxRest = configManager.getConfig().collector.okx_rest;
    const res = await fetchJson<{ code?: string; data?: Array<{ last?: string }> }>(
      `${okxRest}/api/v5/market/ticker?instId=BTC-USDT-SWAP`,
      undefined,
      3500
    );
    const valid = res.ok && res.data?.code === '0' && Number(res.data?.data?.[0]?.last || 0) > 0;
    return { ok: valid, latencyMs: res.latencyMs, status: res.status };
  }

  public async checkSymbolSupported(symbol: string): Promise<boolean> {
    await this.ensureSwapInstruments();
    const swapId = toOkxSwapInstId(symbol);
    if (this.ctValMap.has(swapId)) {
      return true;
    }
    const okxRest = configManager.getConfig().collector.okx_rest;
    const res = await fetchJson<{ code?: string; data?: Array<{ last?: string }> }>(
      `${okxRest}/api/v5/market/ticker?instId=${swapId}`,
      undefined,
      4000
    );
    return res.ok && res.data?.code === '0' && Number(res.data?.data?.[0]?.last || 0) > 0;
  }

  private async fetchOkxCandlesPaginated(
    instId: string,
    bar: '1H' | '5m' | '1D',
    targetCount: number
  ): Promise<string[][]> {
    const okxRest = configManager.getConfig().collector.okx_rest;
    const collected: string[][] = [];
    let afterCursor = '';

    while (collected.length < targetCount) {
      const batchLimit = Math.min(100, targetCount - collected.length);
      const afterParam = afterCursor ? `&after=${afterCursor}` : '';
      const url = `${okxRest}/api/v5/market/candles?instId=${instId}&bar=${bar}&limit=${batchLimit}${afterParam}`;
      const res = await fetchJson<{ code?: string; data?: string[][] }>(url, undefined, 6500);
      const rows = res.data?.data;
      if (!res.ok || !Array.isArray(rows) || rows.length === 0) {
        break;
      }
      collected.push(...rows);
      const oldestTs = rows[rows.length - 1][0];
      if (!oldestTs || oldestTs === afterCursor || rows.length < batchLimit) {
        break;
      }
      afterCursor = oldestTs;
    }

    // OKX 默认按时间降序返回，反转为升序并按时间戳去重
    const dedup = new Map<number, string[]>();
    for (const r of collected.reverse()) {
      const ts = Number(r[0]);
      if (ts > 0) dedup.set(ts, r);
    }
    return Array.from(dedup.values()).sort((a, b) => Number(a[0]) - Number(b[0]));
  }

  private async fetchTakerBuyRatioMap(
    baseCoin: string,
    period: '1H' | '5m'
  ): Promise<Map<number, number>> {
    const okxRest = configManager.getConfig().collector.okx_rest;
    const ratioMap = new Map<number, number>();
    const res = await fetchJson<{ code?: string; data?: string[][] }>(
      `${okxRest}/api/v5/rubik/stat/taker-volume?ccy=${baseCoin}&instType=CONTRACTS&period=${period}`,
      undefined,
      5000
    );
    if (res.ok && Array.isArray(res.data?.data)) {
      for (const row of res.data.data) {
        // OKX rubik taker-volume 返回格式: [ts, sellVol, buyVol]
        const ts = Number(row[0]);
        const sellVol = Number(row[1] || 0);
        const buyVol = Number(row[2] || 0);
        const sum = sellVol + buyVol;
        if (ts > 0 && sum > 0) {
          ratioMap.set(ts, buyVol / sum);
        }
      }
    }
    return ratioMap;
  }

  private convertOkxRowsToBars(
    rows: string[][],
    symbol: string,
    marketType: 'futures' | 'spot',
    interval: KlineBar['interval'],
    durationMs: number,
    isSwap: boolean,
    takerRatioMap?: Map<number, number>
  ): KlineBar[] {
    const out: KlineBar[] = [];
    for (const r of rows) {
      const openTime = Number(r[0]);
      const open = Number(r[1]);
      const high = Number(r[2]);
      const low = Number(r[3]);
      const close = Number(r[4]);
      // SWAP: r[5]=张数, r[6]=币数量, r[7]=USDT成交额; SPOT: r[5]=币数量, r[7]=USDT成交额
      const coinVol = isSwap ? Number(r[6] || 0) : Number(r[5] || 0);
      const quoteVol = Number(r[7] || coinVol * close);
      const isClosed = String(r[8] ?? '1') === '1';

      let buyRatio = takerRatioMap?.get(openTime);
      if (buyRatio === undefined) {
        // 对超出 rubik 窗口的更早期 K 线，按多空振幅位置平滑推算主动买占比 (0.36 ~ 0.64)
        const range = Math.max(1e-9, high - low);
        const closePos = (close - low) / range; // 0(最低收) ~ 1(最高收)
        buyRatio = 0.36 + 0.28 * closePos;
      }

      out.push({
        symbol: symbol.toUpperCase(),
        market_type: marketType,
        interval,
        open_time: openTime,
        close_time: openTime + durationMs - 1,
        open,
        high,
        low,
        close,
        volume: coinVol,
        quote_volume: quoteVol,
        taker_buy_quote: Number((quoteVol * buyRatio).toFixed(2)),
        is_closed: isClosed,
      });
    }
    return out;
  }

  public async backfillSymbolHistory(symbol: string): Promise<SymbolBackfillResult | null> {
    await this.ensureSwapInstruments();
    const okxRest = configManager.getConfig().collector.okx_rest;
    const sym = symbol.toUpperCase();
    const baseCoin = sym.replace(/USDT$/, '');
    const swapId = toOkxSwapInstId(sym);
    const spotId = toOkxSpotInstId(sym);
    const ctVal = this.getSwapCtVal(swapId);

    const [
      swap1hRows,
      swap5mRows,
      swap1dRows,
      taker1hMap,
      taker5mMap,
      visionSpotBars,
      tickerRes,
      booksRes,
    ] = await Promise.all([
      this.fetchOkxCandlesPaginated(swapId, '1H', 168),
      this.fetchOkxCandlesPaginated(swapId, '5m', 240),
      this.fetchOkxCandlesPaginated(swapId, '1D', 30),
      this.fetchTakerBuyRatioMap(baseCoin, '1H'),
      this.fetchTakerBuyRatioMap(baseCoin, '5m'),
      fetchBinanceVisionSpotBars(sym),
      fetchJson<{ code?: string; data?: Array<{ last?: string; open24h?: string; sodUtc8?: string }> }>(
        `${okxRest}/api/v5/market/ticker?instId=${swapId}`,
        undefined,
        5000
      ),
      fetchJson<{
        code?: string;
        data?: Array<{ bids?: string[][]; asks?: string[][] }>;
      }>(`${okxRest}/api/v5/market/books?instId=${swapId}&sz=100`, undefined, 5000),
    ]);

    if (!swap1hRows.length) {
      return null;
    }

    const futuresBars: KlineBar[] = [
      ...this.convertOkxRowsToBars(swap1hRows, sym, 'futures', '1h', 3600_000, true, taker1hMap),
      ...this.convertOkxRowsToBars(swap5mRows, sym, 'futures', '5m', 300_000, true, taker5mMap),
      ...this.convertOkxRowsToBars(swap1dRows, sym, 'futures', '1d', 86400_000, true),
    ];

    let spotBars = visionSpotBars;
    if (spotBars.length === 0) {
      const [okxSpot1h, okxSpot5m] = await Promise.all([
        this.fetchOkxCandlesPaginated(spotId, '1H', 168),
        this.fetchOkxCandlesPaginated(spotId, '5m', 240),
      ]);
      spotBars = [
        ...this.convertOkxRowsToBars(okxSpot1h, sym, 'spot', '1h', 3600_000, false),
        ...this.convertOkxRowsToBars(okxSpot5m, sym, 'spot', '5m', 300_000, false),
      ];
    }

    const tk = tickerRes.data?.data?.[0];
    const fallbackClose = futuresBars.filter((b) => b.interval === '1h').at(-1)?.close ?? 0;
    const lastPrice = Number(tk?.last || fallbackClose);
    const open24h = Number(tk?.open24h || 0);
    const openUtc8Price = Number(tk?.sodUtc8 || 0);
    const change24hPct = open24h > 0 && lastPrice > 0 ? ((lastPrice - open24h) / open24h) * 100 : 0;

    const bookData = booksRes.data?.data?.[0];
    const bids: Array<[number, number]> = (bookData?.bids || []).map((b) => [
      Number(b[0]),
      Number(b[1]) * ctVal,
    ]);
    const asks: Array<[number, number]> = (bookData?.asks || []).map((a) => [
      Number(a[0]),
      Number(a[1]) * ctVal,
    ]);

    return {
      symbol: sym,
      futuresBars,
      spotBars,
      bids,
      asks,
      lastPrice,
      change24hPct,
      openUtc8Price: openUtc8Price > 0 ? openUtc8Price : undefined,
    };
  }

  public async pollDerivativesMetrics(symbols: string[]): Promise<Map<string, DerivativesMetric>> {
    await this.ensureSwapInstruments();
    const okxRest = configManager.getConfig().collector.okx_rest;
    const result = new Map<string, DerivativesMetric>();

    await Promise.all(
      symbols.map(async (rawSym) => {
        const sym = rawSym.toUpperCase();
        const swapId = toOkxSwapInstId(sym);
        const [oiRes, fundRes, markRes] = await Promise.all([
          fetchJson<{ data?: Array<{ oiCcy?: string; oiUsd?: string }> }>(
            `${okxRest}/api/v5/public/open-interest?instType=SWAP&instId=${swapId}`,
            undefined,
            5000
          ),
          fetchJson<{ data?: Array<{ fundingRate?: string }> }>(
            `${okxRest}/api/v5/public/funding-rate?instId=${swapId}`,
            undefined,
            5000
          ),
          fetchJson<{ data?: Array<{ markPx?: string }> }>(
            `${okxRest}/api/v5/public/mark-price?instType=SWAP&instId=${swapId}`,
            undefined,
            5000
          ),
        ]);

        const oiItem = oiRes.data?.data?.[0];
        const oiCoins = Number(oiItem?.oiCcy || 0);
        const markPrice = Number(markRes.data?.data?.[0]?.markPx || 0);
        const oiUsd = Number(oiItem?.oiUsd || oiCoins * markPrice);
        const fundingRate = Number(fundRes.data?.data?.[0]?.fundingRate || 0);

        if (oiCoins > 0 && (oiUsd > 0 || markPrice > 0)) {
          result.set(sym, {
            symbol: sym,
            oiCoins,
            oiUsd: oiUsd > 0 ? oiUsd : oiCoins * markPrice,
            fundingRate,
            markPrice,
          });
        }
      })
    );
    return result;
  }

  public startRealtimeStream(
    symbols: string[],
    handlers: StreamEventHandlers
  ): ExchangeStreamHandle {
    let stopped = false;
    let publicWs: WebSocket | null = null;
    let businessWs: WebSocket | null = null;
    let pubPingTimer: NodeJS.Timeout | null = null;
    let bizPingTimer: NodeJS.Timeout | null = null;
    let pubReconnectTimer: NodeJS.Timeout | null = null;
    let bizReconnectTimer: NodeJS.Timeout | null = null;
    let depthFlushTimer: NodeJS.Timeout | null = null;
    let pubFailures = 0;

    const cfg = configManager.getConfig().collector;
    const upperSyms = symbols.map((s) => s.toUpperCase());
    const watchedSet = new Set(upperSyms);

    // 维护 OKX books (400档) 本地增量盘口镜像
    const localOrderbooks = new Map<
      string,
      { bids: Map<number, number>; asks: Map<number, number>; dirty: boolean }
    >();

    // 维护当前 5 分钟 K 线的实时主动买成交额累加池 (补充 OKX candle5m 无 takerBuy 字段)
    const live5mTakerBuy = new Map<string, { bucketTs: number; buyQuote: number; totalQuote: number }>();

    const record5mTakerVolume = (
      marketType: 'futures' | 'spot',
      sym: string,
      isBuy: boolean,
      quoteUsd: number,
      tsMs: number
    ) => {
      const bucketTs = Math.floor(tsMs / 300_000) * 300_000;
      const key = `${marketType}:${sym}`;
      const cur = live5mTakerBuy.get(key);
      if (!cur || cur.bucketTs !== bucketTs) {
        live5mTakerBuy.set(key, {
          bucketTs,
          buyQuote: isBuy ? quoteUsd : 0,
          totalQuote: quoteUsd,
        });
      } else {
        cur.totalQuote += quoteUsd;
        if (isBuy) cur.buyQuote += quoteUsd;
      }
    };

    void this.ensureSwapInstruments();

    depthFlushTimer = setInterval(() => {
      for (const [sym, book] of localOrderbooks.entries()) {
        if (!book.dirty) continue;
        book.dirty = false;
        const bids = Array.from(book.bids.entries())
          .sort((a, b) => b[0] - a[0])
          .slice(0, 80);
        const asks = Array.from(book.asks.entries())
          .sort((a, b) => a[0] - b[0])
          .slice(0, 80);
        if (bids.length > 0 && asks.length > 0) {
          handlers.onDepth({ symbol: sym, bids, asks });
        }
      }
    }, 450);
    depthFlushTimer.unref();

    const connectPublicWs = () => {
      if (stopped || !upperSyms.length) return;
      const ws = createOutboundWebSocket(cfg.okx_public_ws);
      publicWs = ws;

      ws.on('open', () => {
        pubFailures = 0;
        handlers.onConnectionStatusChange(true);

        const args: Array<Record<string, string>> = [
          { channel: 'liquidation-orders', instType: 'SWAP' },
        ];
        for (const sym of upperSyms) {
          const swapId = toOkxSwapInstId(sym);
          const spotId = toOkxSpotInstId(sym);
          args.push(
            { channel: 'tickers', instId: swapId },
            { channel: 'trades', instId: swapId },
            { channel: 'books', instId: swapId }
          );
          if (cfg.enable_spot_stream) {
            args.push({ channel: 'trades', instId: spotId });
          }
        }
        ws.send(JSON.stringify({ op: 'subscribe', args }));

        if (pubPingTimer) clearInterval(pubPingTimer);
        pubPingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send('ping');
          }
        }, 18000);
        pubPingTimer.unref();
      });

      ws.on('message', (buf) => {
        const raw = buf.toString();
        if (raw === 'pong') return;

        try {
          const msg = JSON.parse(raw) as {
            arg?: { channel?: string; instId?: string };
            action?: string;
            data?: any[];
          };
          const channel = msg.arg?.channel;
          const instId = String(msg.arg?.instId || '');
          const dataArr = msg.data;
          if (!channel || !Array.isArray(dataArr) || dataArr.length === 0) return;

          const nowMs = Date.now();

          if (channel === 'trades') {
            const isSwap = instId.endsWith('-SWAP');
            const sym = fromOkxInstId(instId);
            if (!watchedSet.has(sym)) return;
            const ctVal = isSwap ? this.getSwapCtVal(instId) : 1;
            const marketType = isSwap ? 'futures' : 'spot';

            for (const t of dataArr) {
              const price = Number(t.px || 0);
              const rawSz = Number(t.sz || 0);
              const coinQty = rawSz * ctVal;
              const ts = Number(t.ts || nowMs);
              const isBuy = String(t.side || '').toLowerCase() === 'buy';

              if (isSwap) {
                handlers.onLatencySample(Math.max(8, Math.min(999, nowMs - ts)));
              }
              record5mTakerVolume(marketType, sym, isBuy, price * coinQty, ts);

              handlers.onTrade({
                symbol: sym,
                marketType,
                isBuyerAggressor: isBuy,
                price,
                quantity: coinQty,
                timestampMs: ts,
              });
            }
          } else if (channel === 'tickers') {
            const sym = fromOkxInstId(instId);
            if (!watchedSet.has(sym)) return;
            const tk = dataArr[0];
            const last = Number(tk.last || 0);
            const open24h = Number(tk.open24h || 0);
            const sodUtc8 = Number(tk.sodUtc8 || 0);
            const chg = open24h > 0 && last > 0 ? ((last - open24h) / open24h) * 100 : 0;
            if (last > 0) {
              handlers.onTicker({
                symbol: sym,
                price: last,
                change24hPct: chg,
                openUtc8Price: sodUtc8 > 0 ? sodUtc8 : undefined,
                timestampMs: Number(tk.ts || nowMs),
              });
            }
          } else if (channel === 'books') {
            const sym = fromOkxInstId(instId);
            if (!watchedSet.has(sym)) return;
            const ctVal = this.getSwapCtVal(instId);
            let book = localOrderbooks.get(sym);
            if (!book || msg.action === 'snapshot') {
              book = { bids: new Map(), asks: new Map(), dirty: true };
              localOrderbooks.set(sym, book);
            }
            const item = dataArr[0];
            for (const b of item.bids || []) {
              const p = Number(b[0]);
              const q = Number(b[1]) * ctVal;
              if (q <= 0) book.bids.delete(p);
              else book.bids.set(p, q);
            }
            for (const a of item.asks || []) {
              const p = Number(a[0]);
              const q = Number(a[1]) * ctVal;
              if (q <= 0) book.asks.delete(p);
              else book.asks.set(p, q);
            }
            book.dirty = true;
          } else if (channel === 'liquidation-orders') {
            for (const liqGroup of dataArr) {
              const gInstId = String(liqGroup.instId || '');
              if (!gInstId.endsWith('-USDT-SWAP')) continue;
              const sym = fromOkxInstId(gInstId);
              if (!watchedSet.has(sym)) continue;
              const ctVal = this.getSwapCtVal(gInstId);

              for (const det of liqGroup.details || []) {
                const price = Number(det.bkPx || 0);
                const coinQty = Number(det.sz || 0) * ctVal;
                const ts = Number(det.ts || nowMs);
                // OKX liquidation side='buy' 表示空头仓位被强平买入回补
                const isBuyLiq = String(det.side || '').toLowerCase() === 'buy';
                if (price > 0 && coinQty > 0) {
                  handlers.onTrade({
                    symbol: sym,
                    marketType: 'futures',
                    isBuyerAggressor: isBuyLiq,
                    price,
                    quantity: coinQty,
                    timestampMs: ts,
                    isLiquidation: true,
                  });
                }
              }
            }
          }
        } catch {
          // 忽略单帧解析异常
        }
      });

      ws.on('close', () => {
        if (pubPingTimer) clearInterval(pubPingTimer);
        if (stopped) return;
        pubFailures += 1;
        handlers.onConnectionStatusChange(false, `OKX Public WS closed (retry #${pubFailures})`);
        const delay = Math.min(20000, 1500 * Math.pow(1.7, Math.min(5, pubFailures)));
        pubReconnectTimer = setTimeout(connectPublicWs, delay);
      });

      ws.on('error', () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      });
    };

    const connectBusinessWs = () => {
      if (stopped || !upperSyms.length) return;
      const ws = createOutboundWebSocket(cfg.okx_business_ws);
      businessWs = ws;

      ws.on('open', () => {
        const args: Array<Record<string, string>> = [];
        for (const sym of upperSyms) {
          args.push({ channel: 'candle5m', instId: toOkxSwapInstId(sym) });
          if (cfg.enable_spot_stream) {
            args.push({ channel: 'candle5m', instId: toOkxSpotInstId(sym) });
          }
        }
        ws.send(JSON.stringify({ op: 'subscribe', args }));

        if (bizPingTimer) clearInterval(bizPingTimer);
        bizPingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send('ping');
          }
        }, 18000);
        bizPingTimer.unref();
      });

      ws.on('message', (buf) => {
        const raw = buf.toString();
        if (raw === 'pong') return;
        try {
          const msg = JSON.parse(raw) as {
            arg?: { channel?: string; instId?: string };
            data?: string[][];
          };
          if (msg.arg?.channel !== 'candle5m' || !Array.isArray(msg.data)) return;
          const instId = String(msg.arg.instId || '');
          const isSwap = instId.endsWith('-SWAP');
          const sym = fromOkxInstId(instId);
          if (!watchedSet.has(sym)) return;
          const marketType = isSwap ? 'futures' : 'spot';

          for (const r of msg.data) {
            const openTime = Number(r[0]);
            const open = Number(r[1]);
            const high = Number(r[2]);
            const low = Number(r[3]);
            const close = Number(r[4]);
            const coinVol = isSwap ? Number(r[6] || 0) : Number(r[5] || 0);
            const quoteVol = Number(r[7] || coinVol * close);

            const acc = live5mTakerBuy.get(`${marketType}:${sym}`);
            let takerBuyQuote = quoteVol * 0.5;
            if (acc && acc.bucketTs === openTime && acc.totalQuote > 0) {
              const liveRatio = acc.buyQuote / acc.totalQuote;
              takerBuyQuote = quoteVol * liveRatio;
            } else {
              const span = Math.max(1e-9, high - low);
              takerBuyQuote = quoteVol * (0.36 + 0.28 * ((close - low) / span));
            }

            handlers.onKline({
              symbol: sym,
              market_type: marketType,
              interval: '5m',
              open_time: openTime,
              close_time: openTime + 299_999,
              open,
              high,
              low,
              close,
              volume: coinVol,
              quote_volume: quoteVol,
              taker_buy_quote: Number(takerBuyQuote.toFixed(2)),
              is_closed: String(r[8] ?? '0') === '1',
            });
          }
        } catch {
          // ignore
        }
      });

      ws.on('close', () => {
        if (bizPingTimer) clearInterval(bizPingTimer);
        if (!stopped) {
          bizReconnectTimer = setTimeout(connectBusinessWs, 3500);
        }
      });

      ws.on('error', () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      });
    };

    connectPublicWs();
    connectBusinessWs();

    return {
      stop: () => {
        stopped = true;
        if (pubPingTimer) clearInterval(pubPingTimer);
        if (bizPingTimer) clearInterval(bizPingTimer);
        if (pubReconnectTimer) clearTimeout(pubReconnectTimer);
        if (bizReconnectTimer) clearTimeout(bizReconnectTimer);
        if (depthFlushTimer) clearInterval(depthFlushTimer);
        try {
          publicWs?.close();
          businessWs?.close();
        } catch {
          // ignore
        }
      },
    };
  }
}
