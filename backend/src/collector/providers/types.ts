/**
 * 多源交易所实时行情适配器统一接口定义
 */
import type { ExchangeId, KlineBar, MarketType } from '../../types/domain.js';

export interface RawTradeTick {
  symbol: string;
  marketType: MarketType;
  isBuyerAggressor: boolean;
  price: number;
  quantity: number; // 统一换算为真实币本位数量 (如 BTC 颗数)，绝非合约张数
  timestampMs: number;
  isLiquidation?: boolean;
}

export interface RawTickerUpdate {
  symbol: string;
  price: number;
  change24hPct: number;
  openUtc8Price?: number;
  timestampMs: number;
}

export interface RawDepthSnapshot {
  symbol: string;
  bids: Array<[number, number]>; // [price, coinQty]
  asks: Array<[number, number]>; // [price, coinQty]
  updateId?: number;
}

export interface DerivativesMetric {
  symbol: string;
  oiCoins: number;
  oiUsd: number;
  fundingRate: number;
  markPrice: number;
}

export interface SymbolBackfillResult {
  symbol: string;
  futuresBars: KlineBar[];
  spotBars: KlineBar[];
  bids: Array<[number, number]>;
  asks: Array<[number, number]>;
  lastPrice: number;
  change24hPct: number;
  openUtc8Price?: number;
}

export interface StreamEventHandlers {
  onTrade: (tick: RawTradeTick) => void;
  onTicker: (ticker: RawTickerUpdate) => void;
  onDepth: (depth: RawDepthSnapshot) => void;
  onKline: (bar: KlineBar) => void;
  onLatencySample: (latencyMs: number) => void;
  onConnectionStatusChange: (connected: boolean, reason?: string) => void;
}

export interface ExchangeStreamHandle {
  stop: () => void;
}

export interface ExchangeProvider {
  readonly id: ExchangeId;
  readonly displayName: string;

  /** 启动前快速探针：检测当前网络下该交易所公开行情 REST 是否 200 可达及延迟 */
  probeHealth(): Promise<{ ok: boolean; latencyMs: number; status: number }>;

  /** 校验某个标准化交易对 (如 BTCUSDT / PEPEUSDT) 在该交易所合约市场是否存在 */
  checkSymbolSupported(symbol: string): Promise<boolean>;

  /** 回填单个币种近 7 天的 1h/5m/1d 合约+现货 K 线、最新价及 100 档深度快照 */
  backfillSymbolHistory(symbol: string): Promise<SymbolBackfillResult | null>;

  /** 批量轮询监控币种的合约持仓量 (OI) 与资金费率 */
  pollDerivativesMetrics(symbols: string[]): Promise<Map<string, DerivativesMetric>>;

  /** 启动多币种永续合约 + 现货常驻 WebSocket 实时流 */
  startRealtimeStream(symbols: string[], handlers: StreamEventHandlers): ExchangeStreamHandle;
}
