/**
 * 全局行情、分价多空合约筹码、盘口防欺诈、实名巨鲸与买卖信号 TypeScript 类型定义
 */

export type MarketType = 'futures' | 'spot';
export type HorizonType = 'LONG_TERM' | 'SHORT_TERM';
export type ChartTimeframeOption = 'time' | '1m' | '5m' | '15m' | '1h' | '4h' | '1d';
export type RefreshIntervalOption = 0 | 250 | 3000 | 5000 | 15000 | 30000;
export type PreferredExchangeOption = 'auto' | 'binance' | 'okx' | 'bitget';
export type PriceChangeBasis = 'UTC8' | 'ROLLING24H';

export interface SymbolTickerInfo {
  symbol: string;
  price: number;
  change_24h_pct: number;
  change_rolling_24h_pct?: number;
  open_utc8_price?: number;
  funding_rate: number;
  oi_change_pct: number;
}

export interface StorageHealthInfo {
  db_size_mb: number;
  retention_days: number;
  collected_days: number;
  last_clean_time_ms: number;
  next_clean_in_seconds: number;
  row_counts: {
    price_buckets: number;
    klines: number;
    significant_trades: number;
    whale_deltas: number;
    trading_signals: number;
  };
}

export interface SystemStatusResponse {
  symbols: string[];
  tickers: SymbolTickerInfo[];
  large_trade_thresholds: Record<string, number>;
  connection_mode: 'LIVE_STREAM' | 'RECONNECTING' | 'SANDBOX_FALLBACK' | 'INITIALIZING';
  ws_latency_ms: number;
  active_exchange?: 'binance' | 'okx' | 'bitget';
  preferred_exchange?: PreferredExchangeOption;
  active_source_label?: string;
  symbol_sources?: Record<string, string>;
  storage: StorageHealthInfo;
  fault_guard?: {
    supervised: boolean;
    uptime_seconds: number;
    restart_count: number;
    last_restart_reason: string;
    absorbed_faults: number;
  };
}

export interface ClusteredTradeItem {
  id: string;
  symbol: string;
  market_type: MarketType;
  side: 'BUY' | 'SELL';
  action_type:
    | 'LONG_OPEN'
    | 'SHORT_OPEN'
    | 'LONG_CLOSE'
    | 'SHORT_CLOSE'
    | 'SPOT_BUY'
    | 'SPOT_SELL'
    | 'LONG_LIQ'
    | 'SHORT_LIQ';
  price: number;
  quantity: number;
  quote_volume: number;
  trade_count: number;
  slippage_ticks: number;
  is_whale_trade: boolean;
  is_liquidation: boolean;
  timestamp: number;
}

export interface OrderbookWallItem {
  price_level: number;
  side: 'BID' | 'ASK';
  visible_qty: number;
  visible_usd: number;
  max_visible_qty: number;
  traded_against_qty: number;
  first_seen_ms: number;
  age_seconds: number;
  age_weight: number;
  pull_ratio: number;
  iceberg_ratio: number;
  status: 'CONFIRMED_WALL' | 'ICEBERG' | 'CANDIDATE' | 'SPOOF_PULLED';
}

export interface MicrostructureSnapshot {
  mid_price: number;
  vamp_price: number;
  vamp_bias_bps: number;
  obi_top20: number;
  active_walls: OrderbookWallItem[];
  recent_spoofs: OrderbookWallItem[];
}

export interface AlgoFootprintInfo {
  pattern_type: 'TWAP_BUY' | 'TWAP_SELL' | 'WASH_TRADING' | 'NORMAL';
  confidence: number;
  interval_regularity: number;
  lot_clustering: number;
  dominant_lot_size: number;
  summary_text: string;
}

export interface TradeFlowPageResponse {
  symbol: string;
  current_price: number;
  summary: {
    buy_1h_usd: number;
    sell_1h_usd: number;
    net_cvd_1h_usd: number;
    buy_24h_usd: number;
    sell_24h_usd: number;
    net_cvd_24h_usd: number;
    whale_count_24h: number;
    long_liq_24h_usd: number;
    short_liq_24h_usd: number;
  };
  trades: ClusteredTradeItem[];
  microstructure: MicrostructureSnapshot;
  algo_footprint: AlgoFootprintInfo;
}

export interface PriceProfileLevel {
  price: number;
  long_usd: number;
  short_usd: number;
  net_usd: number;
  long_pct: number;
  short_pct: number;
  long_bar_ratio: number;
  short_bar_ratio: number;
  in_value_area: boolean;
  node_type: 'POC' | 'HVN' | 'LVN' | 'NORMAL';
  wall?: OrderbookWallItem | null;
}

export interface PositionProfileData {
  bin_size: number;
  poc_price: number;
  vah_price: number;
  val_price: number;
  dominant_long_zone: number;
  dominant_short_zone: number;
  levels: PriceProfileLevel[];
  quadrant_summary: {
    long_open_usd: number;
    short_open_usd: number;
    long_close_usd: number;
    short_close_usd: number;
    long_open_pct: number;
    short_open_pct: number;
    long_close_pct: number;
    short_close_pct: number;
  };
}

export interface DualCvdPoint {
  time: number;
  open_time: number;
  futures_cvd: number;
  spot_cvd: number;
  futures_delta: number;
  spot_delta: number;
}

export interface KlineChartPoint {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface DimensionBreakdown {
  location_score: number;
  location_reason: string;
  position_score: number;
  position_reason: string;
  flow_cvd_score: number;
  flow_cvd_reason: string;
  trigger_score: number;
  trigger_reason: string;
  wash_penalty: number;
  wash_warning: string;
}

export type SignalOutcomeStatus =
  | 'HIT_TP2'
  | 'HIT_TP1'
  | 'IN_PROFIT'
  | 'PENDING_ENTRY'
  | 'STOPPED_OUT';

export interface TradingSignalItem {
  id: string;
  symbol: string;
  horizon: HorizonType;
  grade: 'A' | 'B';
  direction: 'LONG' | 'SHORT';
  total_score: number;
  trigger_price: number;
  entry_low: number;
  entry_high: number;
  stop_loss: number;
  take_profit_1: number;
  take_profit_2: number;
  risk_reward: number;
  summary: string;
  breakdown: DimensionBreakdown;
  created_at: number;
  outcome_status?: SignalOutcomeStatus;
  outcome_pnl_pct?: number;
}

export interface HorizonVerdictData {
  symbol: string;
  horizon: HorizonType;
  grade: 'A' | 'B' | 'WAIT';
  direction: 'LONG' | 'SHORT';
  action_label: string;
  trend_label?: string;
  total_score: number;
  long_score: number;
  short_score: number;
  current_price: number;
  entry_low: number;
  entry_high: number;
  stop_loss: number;
  take_profit_1: number;
  take_profit_2: number;
  risk_reward: number;
  atr: number;
  poc_price: number;
  val_price: number;
  vah_price: number;
  summary: string;
  breakdown: DimensionBreakdown;
}

export interface PositionAnalysisResponse {
  symbol: string;
  horizon: HorizonType;
  chart_mode?: ChartTimeframeOption;
  interval: string;
  current_price: number;
  klines: KlineChartPoint[];
  profile: PositionProfileData;
  dual_cvd: {
    series: DualCvdPoint[];
    divergence_type: string;
    absorption_type: string;
    spot_net_delta: number;
    futures_net_delta: number;
    atr: number;
    sfp_signal: string;
    summary_text: string;
  };
  whale_compare: {
    long_total_usd: number;
    short_total_usd: number;
    avg_long_entry: number;
    avg_short_entry: number;
    whale_count: number;
  };
  signals: TradingSignalItem[];
}

export interface WhalePositionItem {
  address: string;
  symbol: string;
  label: string;
  win_rate: number;
  side: 'LONG' | 'SHORT';
  leverage: number;
  position_size: number;
  position_usd: number;
  entry_price: number;
  liquidation_price: number | null;
  unrealized_pnl: number;
  latest_action: 'HOLD' | 'NEW_OPEN' | 'ADD_POS' | 'REDUCE_POS' | 'REVERSE_POS';
  updated_at: number;
}

export interface WhaleDeltaItem {
  id: string;
  address: string;
  label: string;
  symbol: string;
  action: 'NEW_OPEN' | 'ADD_POS' | 'REDUCE_POS' | 'REVERSE_POS' | 'CLOSE_ALL';
  side: 'LONG' | 'SHORT';
  prev_usd: number;
  curr_usd: number;
  delta_usd: number;
  entry_price: number;
  mark_price: number;
  timestamp: number;
}

export interface WhaleTrackerResponse {
  summary: {
    long_total_usd: number;
    short_total_usd: number;
    net_delta_24h_usd: number;
    smart_money_long_pct: number;
    active_whale_count: number;
    delta_events_24h: number;
  };
  positions: WhalePositionItem[];
  deltas: WhaleDeltaItem[];
}

export interface SignalsDashboardResponse {
  symbol: string;
  long_term_verdict: HorizonVerdictData;
  short_term_verdict: HorizonVerdictData;
  signals: TradingSignalItem[];
}

export interface GlobalAlertNotification {
  id: string;
  category: 'WHALE_DELTA' | 'LARGE_TRADE' | 'RESONANCE_SIGNAL';
  symbol: string;
  title: string;
  detail: string;
  accent: 'long' | 'short' | 'whale' | 'gold';
  targetRoute: string;
  count: number;
  timestamp: number;
}
