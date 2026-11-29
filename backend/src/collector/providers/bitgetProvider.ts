/**
 * Bitget V2 公开实时行情适配器 (第 3 顺位热备容灾与新兴小币种覆盖源)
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

function convertBitgetCandles(
  rows: string[][],
  symbol: string,
  marketType: 'futures' | 'spot',
  interval: KlineBar['interval'],
  durationMs: number
): KlineBar[] {
  const sorted = [...rows].sort((a, b) => Number(a[0]) - Number(b[0]));
  return sorted.map((r) => {
    const openTime = Number(r[0]);
    const open = Number(r[1]);
    const high = Number(r[2]);
    const low = Number(r[3]);
    const close = Number(r[4]);
    const coinVol = Number(r[5] || 0);
    const quoteVol = Number(r[6] || coinVol * close);
    const range = Math.max(1e-9, high - low);
    const buyRatio = 0.36 + 0.28 * ((close - low) / range);

    return {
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
      is_closed: true,
    };
  });
}

export class BitgetProvider implements ExchangeProvider {
  public readonly id = 'bitget' as const;
  public readonly displayName = 'Bitget (永续合约+现货)';

  public async probeHealth(): Promise<{ ok: boolean; latencyMs: number; status: number }> {
    const bgRest = configManager.getConfig().collector.bitget_rest;
    const res = await fetchJson<{ code?: string; data?: Array<{ lastPr?: string }> }>(
      `${bgRest}/api/v2/mix/market/ticker?productType=USDT-FUTURES&symbol=BTCUSDT`,
      undefined,
      3800
    );
    const valid =
      res.ok && res.data?.code === '00000' && Number(res.data?.data?.[0]?.lastPr || 0) > 0;
    return { ok: valid, latencyMs: res.latencyMs, status: res.status };
  }

  public async checkSymbolSupported(symbol: string): Promise<boolean> {
    const bgRest = configManager.getConfig().collector.bitget_rest;
    const res = await fetchJson<{ code?: string; data?: Array<{ lastPr?: string }> }>(
      `${bgRest}/api/v2/mix/market/ticker?productType=USDT-FUTURES&symbol=${symbol.toUpperCase()}`,
      undefined,
      4000
    );
    return res.ok && res.data?.code === '00000' && Number(res.data?.data?.[0]?.lastPr || 0) > 0;
  }

  public async backfillSymbolHistory(symbol: string): Promise<SymbolBackfillResult | null> {
    const bgRest = configManager.getConfig().collector.bitget_rest;
    const sym = symbol.toUpperCase();

    const [f1h, f5m, f1d, visionSpot, tkRes, depthRes] = await Promise.all([
      fetchJson<{ code?: string; data?: string[][] }>(
        `${bgRest}/api/v2/mix/market/candles?symbol=${sym}&productType=USDT-FUTURES&granularity=1H&limit=168`
      ),
      fetchJson<{ code?: string; data?: string[][] }>(
        `${bgRest}/api/v2/mix/market/candles?symbol=${sym}&productType=USDT-FUTURES&granularity=5m&limit=240`
      ),
      fetchJson<{ code?: string; data?: string[][] }>(
        `${bgRest}/api/v2/mix/market/candles?symbol=${sym}&productType=USDT-FUTURES&granularity=1D&limit=30`
      ),
      fetchBinanceVisionSpotBars(sym),
      fetchJson<{
        code?: string;
        data?: Array<{ lastPr?: string; change24h?: string }>;
      }>(`${bgRest}/api/v2/mix/market/ticker?productType=USDT-FUTURES&symbol=${sym}`),
      fetchJson<{
        code?: string;
        data?: { bids?: Array<[number | string, number | string]>; asks?: Array<[number | string, number | string]> };
      }>(`${bgRest}/api/v2/mix/market/merge-depth?symbol=${sym}&productType=USDT-FUTURES&limit=100`),
    ]);

    if (!f1h.ok || !Array.isArray(f1h.data?.data) || f1h.data.data.length === 0) {
      return null;
    }

    const futuresBars: KlineBar[] = [
      ...convertBitgetCandles(f1h.data.data, sym, 'futures', '1h', 3600_000),
      ...(Array.isArray(f5m.data?.data)
        ? convertBitgetCandles(f5m.data!.data!, sym, 'futures', '5m', 300_000)
        : []),
      ...(Array.isArray(f1d.data?.data)
        ? convertBitgetCandles(f1d.data!.data!, sym, 'futures', '1d', 86400_000)
        : []),
    ];

    let spotBars = visionSpot;
    if (spotBars.length === 0) {
      const [s1h, s5m] = await Promise.all([
        fetchJson<{ data?: string[][] }>(
          `${bgRest}/api/v2/spot/market/candles?symbol=${sym}&granularity=1h&limit=168`
        ),
        fetchJson<{ data?: string[][] }>(
          `${bgRest}/api/v2/spot/market/candles?symbol=${sym}&granularity=5min&limit=240`
        ),
      ]);
      spotBars = [
        ...(Array.isArray(s1h.data?.data)
          ? convertBitgetCandles(s1h.data!.data!, sym, 'spot', '1h', 3600_000)
          : []),
        ...(Array.isArray(s5m.data?.data)
          ? convertBitgetCandles(s5m.data!.data!, sym, 'spot', '5m', 300_000)
          : []),
      ];
    }

    const tk = tkRes.data?.data?.[0];
    const fallbackClose = futuresBars.filter((b) => b.interval === '1h').at(-1)?.close ?? 0;
    const lastPrice = Number(tk?.lastPr || fallbackClose);
    const change24hPct = Number(tk?.change24h || 0) * 100;

    const bids: Array<[number, number]> = (depthRes.data?.data?.bids || []).map(([p, q]) => [
      Number(p),
      Number(q),
    ]);
    const asks: Array<[number, number]> = (depthRes.data?.data?.asks || []).map(([p, q]) => [
      Number(p),
      Number(q),
    ]);

    return {
      symbol: sym,
      futuresBars,
      spotBars,
      bids,
      asks,
      lastPrice,
      change24hPct,
    };
  }

  public async pollDerivativesMetrics(symbols: string[]): Promise<Map<string, DerivativesMetric>> {
    const bgRest = configManager.getConfig().collector.bitget_rest;
    const result = new Map<string, DerivativesMetric>();

    await Promise.all(
      symbols.map(async (rawSym) => {
        const sym = rawSym.toUpperCase();
        const [oiRes, fundRes, tkRes] = await Promise.all([
          fetchJson<{ data?: { openInterestList?: Array<{ size?: string }> } }>(
            `${bgRest}/api/v2/mix/market/open-interest?symbol=${sym}&productType=USDT-FUTURES`,
            undefined,
            5000
          ),
          fetchJson<{ data?: Array<{ fundingRate?: string }> }>(
            `${bgRest}/api/v2/mix/market/current-fund-rate?symbol=${sym}&productType=USDT-FUTURES`,
            undefined,
            5000
          ),
          fetchJson<{ data?: Array<{ markPrice?: string; lastPr?: string }> }>(
            `${bgRest}/api/v2/mix/market/ticker?productType=USDT-FUTURES&symbol=${sym}`,
            undefined,
            5000
          ),
        ]);

        const oiCoins = Number(oiRes.data?.data?.openInterestList?.[0]?.size || 0);
        const tk = tkRes.data?.data?.[0];
        const markPrice = Number(tk?.markPrice || tk?.lastPr || 0);
        const fundingRate = Number(fundRes.data?.data?.[0]?.fundingRate || 0);
        if (oiCoins > 0 && markPrice > 0) {
          result.set(sym, {
            symbol: sym,
            oiCoins,
            oiUsd: oiCoins * markPrice,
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
    let ws: WebSocket | null = null;
    let pingTimer: NodeJS.Timeout | null = null;
    let reconnectTimer: NodeJS.Timeout | null = null;
    let failures = 0;

    const cfg = configManager.getConfig().collector;
    const upperSyms = symbols.map((s) => s.toUpperCase());

    const connect = () => {
      if (stopped || !upperSyms.length) return;
      const sock = createOutboundWebSocket(cfg.bitget_ws);
      ws = sock;

      sock.on('open', () => {
        failures = 0;
        handlers.onConnectionStatusChange(true);
        const args: Array<{ instType: string; channel: string; instId: string }> = [];
        for (const sym of upperSyms) {
          args.push(
            { instType: 'USDT-FUTURES', channel: 'trade', instId: sym },
            { instType: 'USDT-FUTURES', channel: 'ticker', instId: sym },
            { instType: 'USDT-FUTURES', channel: 'books15', instId: sym },
            { instType: 'USDT-FUTURES', channel: 'candle5m', instId: sym }
          );
          if (cfg.enable_spot_stream) {
            args.push(
              { instType: 'SPOT', channel: 'trade', instId: sym },
              { instType: 'SPOT', channel: 'candle5m', instId: sym }
            );
          }
        }
        sock.send(JSON.stringify({ op: 'subscribe', args }));

        if (pingTimer) clearInterval(pingTimer);
        pingTimer = setInterval(() => {
          if (sock.readyState === WebSocket.OPEN) {
            sock.send('ping');
          }
        }, 20000);
        pingTimer.unref();
      });

      sock.on('message', (buf) => {
        const raw = buf.toString();
        if (raw === 'pong') return;
        try {
          const msg = JSON.parse(raw) as {
            arg?: { instType?: string; channel?: string; instId?: string };
            data?: any[];
          };
          const instType = msg.arg?.instType;
          const channel = msg.arg?.channel;
          const sym = String(msg.arg?.instId || '').toUpperCase();
          const dataArr = msg.data;
          if (!channel || !sym || !Array.isArray(dataArr) || !dataArr.length) return;

          const marketType = instType === 'SPOT' ? 'spot' : 'futures';
          const nowMs = Date.now();

          if (channel === 'trade') {
            for (const t of dataArr) {
              const price = Number(t.price || t.px || 0);
              const qty = Number(t.size || t.sz || 0);
              const ts = Number(t.ts || nowMs);
              const isBuy = String(t.side || '').toLowerCase() === 'buy';
              if (marketType === 'futures') {
                handlers.onLatencySample(Math.max(8, Math.min(999, nowMs - ts)));
              }
              handlers.onTrade({
                symbol: sym,
                marketType,
                isBuyerAggressor: isBuy,
                price,
                quantity: qty,
                timestampMs: ts,
              });
            }
          } else if (channel === 'ticker') {
            const tk = dataArr[0];
            const last = Number(tk.lastPr || 0);
            const chg = Number(tk.change24h || 0) * 100;
            if (last > 0) {
              handlers.onTicker({
                symbol: sym,
                price: last,
                change24hPct: chg,
                timestampMs: Number(tk.ts || nowMs),
              });
            }
          } else if (channel === 'books15') {
            const b = dataArr[0];
            const bids: Array<[number, number]> = (b.bids || []).map((x: [string, string]) => [
              Number(x[0]),
              Number(x[1]),
            ]);
            const asks: Array<[number, number]> = (b.asks || []).map((x: [string, string]) => [
              Number(x[0]),
              Number(x[1]),
            ]);
            handlers.onDepth({ symbol: sym, bids, asks });
          } else if (channel === 'candle5m') {
            for (const r of dataArr) {
              const openTime = Number(r[0]);
              const open = Number(r[1]);
              const high = Number(r[2]);
              const low = Number(r[3]);
              const close = Number(r[4]);
              const coinVol = Number(r[5] || 0);
              const quoteVol = Number(r[6] || coinVol * close);
              const span = Math.max(1e-9, high - low);
              const buyRatio = 0.36 + 0.28 * ((close - low) / span);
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
                taker_buy_quote: Number((quoteVol * buyRatio).toFixed(2)),
                is_closed: false,
              });
            }
          }
        } catch {
          // ignore
        }
      });

      sock.on('close', () => {
        if (pingTimer) clearInterval(pingTimer);
        if (stopped) return;
        failures += 1;
        handlers.onConnectionStatusChange(false, `Bitget WS closed (retry #${failures})`);
        reconnectTimer = setTimeout(connect, Math.min(20000, 2000 * failures));
      });

      sock.on('error', () => {
        try {
          sock.close();
        } catch {
          // ignore
        }
      });
    };

    connect();

    return {
      stop: () => {
        stopped = true;
        if (pingTimer) clearInterval(pingTimer);
        if (reconnectTimer) clearTimeout(reconnectTimer);
        try {
          ws?.close();
        } catch {
          // ignore
        }
      },
    };
  }
}
