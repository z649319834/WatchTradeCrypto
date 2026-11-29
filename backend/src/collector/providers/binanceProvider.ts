/**
 * Binance 实时行情适配器 + Binance Vision 免地区限制现货公开镜像助手
 * - 当宿主机开启代理或处于非受限地区时，fapi.binance.com 返回 200，作为第 1 顺位主源；
 * - 即使在直连受限环境下，data-api.binance.vision 依然 200 可达，专职提供带精确 taker_buy_quote 的现货历史 K 线。
 */
import WebSocket from 'ws';
import { configManager } from '../../config/configManager.js';
import type { KlineBar, MarketType } from '../../types/domain.js';
import { createOutboundWebSocket, fetchJson } from '../httpClient.js';
import type {
  DerivativesMetric,
  ExchangeProvider,
  ExchangeStreamHandle,
  StreamEventHandlers,
  SymbolBackfillResult,
} from './types.js';

function parseBinanceKlineRows(
  rawList: unknown[],
  symbol: string,
  marketType: MarketType,
  interval: KlineBar['interval']
): KlineBar[] {
  const out: KlineBar[] = [];
  for (const item of rawList) {
    if (!Array.isArray(item) || item.length < 11) continue;
    out.push({
      symbol: symbol.toUpperCase(),
      market_type: marketType,
      interval,
      open_time: Number(item[0]),
      close_time: Number(item[6]),
      open: Number(item[1]),
      high: Number(item[2]),
      low: Number(item[3]),
      close: Number(item[4]),
      volume: Number(item[5]),
      quote_volume: Number(item[7]),
      taker_buy_quote: Number(item[10]),
      is_closed: true,
    });
  }
  return out;
}

/**
 * 从币安官方免限流公开行情镜像 (data-api.binance.vision) 拉取带原生精确 taker_buy_quote 的现货 K 线
 */
export async function fetchBinanceVisionSpotBars(symbol: string): Promise<KlineBar[]> {
  const visionBase =
    configManager.getConfig().collector.binance_vision_rest || 'https://data-api.binance.vision';
  const sym = symbol.toUpperCase();
  const [res1h, res5m] = await Promise.all([
    fetchJson<unknown[]>(
      `${visionBase}/api/v3/klines?symbol=${sym}&interval=1h&limit=168`,
      undefined,
      7000
    ),
    fetchJson<unknown[]>(
      `${visionBase}/api/v3/klines?symbol=${sym}&interval=5m&limit=240`,
      undefined,
      7000
    ),
  ]);

  const bars: KlineBar[] = [];
  if (res1h.ok && Array.isArray(res1h.data)) {
    bars.push(...parseBinanceKlineRows(res1h.data, sym, 'spot', '1h'));
  }
  if (res5m.ok && Array.isArray(res5m.data)) {
    bars.push(...parseBinanceKlineRows(res5m.data, sym, 'spot', '5m'));
  }
  return bars;
}

export class BinanceProvider implements ExchangeProvider {
  public readonly id = 'binance' as const;
  public readonly displayName = 'Binance 币安 (永续+现货)';

  public async probeHealth(): Promise<{ ok: boolean; latencyMs: number; status: number }> {
    const fRest = configManager.getConfig().collector.binance_futures_rest;
    const res = await fetchJson<{ symbol?: string; price?: string }>(
      `${fRest}/fapi/v1/ticker/price?symbol=BTCUSDT`,
      undefined,
      3200
    );
    const valid = res.ok && Number(res.data?.price || 0) > 0;
    return { ok: valid, latencyMs: res.latencyMs, status: res.status };
  }

  public async checkSymbolSupported(symbol: string): Promise<boolean> {
    const fRest = configManager.getConfig().collector.binance_futures_rest;
    const res = await fetchJson<{ price?: string }>(
      `${fRest}/fapi/v1/ticker/price?symbol=${symbol.toUpperCase()}`,
      undefined,
      4000
    );
    return res.ok && Number(res.data?.price || 0) > 0;
  }

  public async backfillSymbolHistory(symbol: string): Promise<SymbolBackfillResult | null> {
    const cfg = configManager.getConfig().collector;
    const fRest = cfg.binance_futures_rest;
    const sRest = cfg.binance_vision_rest || cfg.binance_spot_rest;
    const sym = symbol.toUpperCase();

    const [f1h, f5m, f1d, s1h, s5m, ticker24, depthRes] = await Promise.all([
      fetchJson<unknown[]>(`${fRest}/fapi/v1/klines?symbol=${sym}&interval=1h&limit=168`),
      fetchJson<unknown[]>(`${fRest}/fapi/v1/klines?symbol=${sym}&interval=5m&limit=240`),
      fetchJson<unknown[]>(`${fRest}/fapi/v1/klines?symbol=${sym}&interval=1d&limit=30`),
      fetchJson<unknown[]>(`${sRest}/api/v3/klines?symbol=${sym}&interval=1h&limit=168`),
      fetchJson<unknown[]>(`${sRest}/api/v3/klines?symbol=${sym}&interval=5m&limit=240`),
      fetchJson<{ lastPrice?: string; priceChangePercent?: string }>(
        `${fRest}/fapi/v1/ticker/24hr?symbol=${sym}`
      ),
      fetchJson<{ bids?: Array<[string, string]>; asks?: Array<[string, string]> }>(
        `${fRest}/fapi/v1/depth?symbol=${sym}&limit=100`
      ),
    ]);

    if (!f1h.ok || !Array.isArray(f1h.data) || f1h.data.length === 0) {
      return null;
    }

    const futuresBars: KlineBar[] = [
      ...parseBinanceKlineRows(f1h.data, sym, 'futures', '1h'),
      ...(f5m.ok && Array.isArray(f5m.data) ? parseBinanceKlineRows(f5m.data, sym, 'futures', '5m') : []),
      ...(f1d.ok && Array.isArray(f1d.data) ? parseBinanceKlineRows(f1d.data, sym, 'futures', '1d') : []),
    ];

    const spotBars: KlineBar[] = [
      ...(s1h.ok && Array.isArray(s1h.data) ? parseBinanceKlineRows(s1h.data, sym, 'spot', '1h') : []),
      ...(s5m.ok && Array.isArray(s5m.data) ? parseBinanceKlineRows(s5m.data, sym, 'spot', '5m') : []),
    ];

    const last1hClose = futuresBars.filter((b) => b.interval === '1h').at(-1)?.close ?? 0;
    const lastPrice = Number(ticker24.data?.lastPrice || last1hClose);
    const change24hPct = Number(ticker24.data?.priceChangePercent || 0);

    const bids: Array<[number, number]> = (depthRes.data?.bids || []).map(([p, q]) => [
      Number(p),
      Number(q),
    ]);
    const asks: Array<[number, number]> = (depthRes.data?.asks || []).map(([p, q]) => [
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
    const fRest = configManager.getConfig().collector.binance_futures_rest;
    const result = new Map<string, DerivativesMetric>();

    await Promise.all(
      symbols.map(async (rawSym) => {
        const sym = rawSym.toUpperCase();
        const [oiRes, premRes] = await Promise.all([
          fetchJson<{ openInterest?: string }>(
            `${fRest}/fapi/v1/openInterest?symbol=${sym}`,
            undefined,
            5000
          ),
          fetchJson<{ markPrice?: string; lastFundingRate?: string }>(
            `${fRest}/fapi/v1/premiumIndex?symbol=${sym}`,
            undefined,
            5000
          ),
        ]);
        const oiCoins = Number(oiRes.data?.openInterest || 0);
        const markPrice = Number(premRes.data?.markPrice || 0);
        const fundingRate = Number(premRes.data?.lastFundingRate || 0);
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
    let futuresWs: WebSocket | null = null;
    let spotWs: WebSocket | null = null;
    let futReconnectTimer: NodeJS.Timeout | null = null;
    let spotReconnectTimer: NodeJS.Timeout | null = null;
    let futFailures = 0;

    const cfg = configManager.getConfig().collector;
    const normSyms = symbols.map((s) => s.toLowerCase());

    const connectFutures = () => {
      if (stopped || !normSyms.length) return;
      const streams: string[] = [];
      for (const low of normSyms) {
        streams.push(
          `${low}@aggTrade`,
          `${low}@miniTicker`,
          `${low}@forceOrder`,
          `${low}@depth20@500ms`,
          `${low}@kline_5m`
        );
      }
      const url = `${cfg.binance_futures_ws}?streams=${streams.join('/')}`;
      const ws = createOutboundWebSocket(url);
      futuresWs = ws;

      let receivedValidFrame = false;

      ws.on('open', () => {
        // 仅建立 TCP 握手不立即清零失败计数，须收到首帧真实合约行情才确认流健康（防防火墙握手后秒断死循环）
      });

      ws.on('message', (buf) => {
        try {
          const payload = JSON.parse(buf.toString()) as { data?: Record<string, any> };
          const data = payload.data;
          if (!data) return;
          if (!receivedValidFrame) {
            receivedValidFrame = true;
            futFailures = 0;
            handlers.onConnectionStatusChange(true);
          }
          const evt = data.e;
          const nowMs = Date.now();

          if (evt === 'aggTrade') {
            const sym = String(data.s || '').toUpperCase();
            const price = Number(data.p || 0);
            const qty = Number(data.q || 0);
            const tradeTs = Number(data.T || nowMs);
            handlers.onLatencySample(Math.max(5, Math.min(999, nowMs - tradeTs)));
            handlers.onTrade({
              symbol: sym,
              marketType: 'futures',
              isBuyerAggressor: !Boolean(data.m),
              price,
              quantity: qty,
              timestampMs: tradeTs,
            });
          } else if (evt === '24hrMiniTicker') {
            const sym = String(data.s || '').toUpperCase();
            const closeP = Number(data.c || 0);
            const openP = Number(data.o || 0);
            const chgPct = openP > 0 ? ((closeP - openP) / openP) * 100 : 0;
            if (closeP > 0) {
              handlers.onTicker({
                symbol: sym,
                price: closeP,
                change24hPct: chgPct,
                timestampMs: Number(data.E || nowMs),
              });
            }
          } else if (evt === 'forceOrder') {
            const o = data.o || {};
            const sym = String(o.s || '').toUpperCase();
            const price = Number(o.ap || o.p || 0);
            const qty = Number(o.q || 0);
            if (sym && price > 0 && qty > 0) {
              handlers.onTrade({
                symbol: sym,
                marketType: 'futures',
                isBuyerAggressor: String(o.S || '').toUpperCase() === 'BUY',
                price,
                quantity: qty,
                timestampMs: Number(o.T || nowMs),
                isLiquidation: true,
              });
            }
          } else if (evt === 'depthUpdate') {
            const sym = String(data.s || '').toUpperCase();
            const bids: Array<[number, number]> = (data.b || []).map(([p, q]: [string, string]) => [
              Number(p),
              Number(q),
            ]);
            const asks: Array<[number, number]> = (data.a || []).map(([p, q]: [string, string]) => [
              Number(p),
              Number(q),
            ]);
            handlers.onDepth({ symbol: sym, bids, asks, updateId: Number(data.u || 0) });
          } else if (evt === 'kline') {
            const k = data.k || {};
            const sym = String(data.s || '').toUpperCase();
            handlers.onKline({
              symbol: sym,
              market_type: 'futures',
              interval: '5m',
              open_time: Number(k.t || 0),
              close_time: Number(k.T || 0),
              open: Number(k.o || 0),
              high: Number(k.h || 0),
              low: Number(k.l || 0),
              close: Number(k.c || 0),
              volume: Number(k.v || 0),
              quote_volume: Number(k.q || 0),
              taker_buy_quote: Number(k.Q || 0),
              is_closed: Boolean(k.x),
            });
          }
        } catch {
          // 忽略异常单帧
        }
      });

      const scheduleReconnect = (reason: string) => {
        if (stopped) return;
        futFailures += 1;
        handlers.onConnectionStatusChange(false, `${reason} (retry #${futFailures})`);
        const delay = Math.min(20000, 1500 * Math.pow(1.8, Math.min(5, futFailures)));
        futReconnectTimer = setTimeout(connectFutures, delay);
      };

      ws.on('close', () => scheduleReconnect('Binance Futures WS closed'));
      ws.on('error', () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      });
    };

    const connectSpot = () => {
      if (stopped || !cfg.enable_spot_stream || !normSyms.length) return;
      const streams: string[] = [];
      for (const low of normSyms) {
        streams.push(`${low}@aggTrade`, `${low}@kline_5m`);
      }
      const spotBase = cfg.binance_vision_ws || cfg.binance_spot_ws;
      const url = `${spotBase}?streams=${streams.join('/')}`;
      const ws = createOutboundWebSocket(url);
      spotWs = ws;

      ws.on('message', (buf) => {
        try {
          const payload = JSON.parse(buf.toString()) as { data?: Record<string, any> };
          const data = payload.data;
          if (!data) return;
          if (data.e === 'aggTrade') {
            handlers.onTrade({
              symbol: String(data.s || '').toUpperCase(),
              marketType: 'spot',
              isBuyerAggressor: !Boolean(data.m),
              price: Number(data.p || 0),
              quantity: Number(data.q || 0),
              timestampMs: Number(data.T || Date.now()),
            });
          } else if (data.e === 'kline') {
            const k = data.k || {};
            handlers.onKline({
              symbol: String(data.s || '').toUpperCase(),
              market_type: 'spot',
              interval: '5m',
              open_time: Number(k.t || 0),
              close_time: Number(k.T || 0),
              open: Number(k.o || 0),
              high: Number(k.h || 0),
              low: Number(k.l || 0),
              close: Number(k.c || 0),
              volume: Number(k.v || 0),
              quote_volume: Number(k.q || 0),
              taker_buy_quote: Number(k.Q || 0),
              is_closed: Boolean(k.x),
            });
          }
        } catch {
          // ignore
        }
      });

      ws.on('close', () => {
        if (!stopped) {
          spotReconnectTimer = setTimeout(connectSpot, 3500);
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

    connectFutures();
    connectSpot();

    return {
      stop: () => {
        stopped = true;
        if (futReconnectTimer) clearTimeout(futReconnectTimer);
        if (spotReconnectTimer) clearTimeout(spotReconnectTimer);
        try {
          futuresWs?.close();
          spotWs?.close();
        } catch {
          // ignore
        }
      },
    };
  }
}
