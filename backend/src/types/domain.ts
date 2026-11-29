/**
 * 全局标准化领域模型与前后端契约类型定义
 */

export type MarketType = 'futures' | 'spot';
export type HorizonType = 'LONG_TERM' | 'SHORT_TERM';
export type ExchangeId = 'binance' | 'okx' | 'bitget';
export type PreferredExchangeMode = 'auto' | ExchangeId;
export type ConnectionMode = 'LIVE_STREAM' | 'RECONNECTING' | 'INITIALIZING';

export type TradeActionType =
  | 'LONG_OPEN'
  | 'SHORT_OPEN'
  | 'LONG_CLOSE'
  | 'SHORT_CLOSE'
  | 'SPOT_BUY'
  | 'SPOT_SELL'
  | 'LONG_LIQ'
  | 'SHORT_LIQ';

export interface ClusteredTradeEvent {
  id: string;
  symbol: string;
  market_type: MarketType;
  side: 'BUY' | 'SELL';
  action_type: TradeActionType;
  price: number;
  quantity: number;
  quote_volume: number;
  trade_count: number;
  slippage_ticks: number;
  is_whale_trade: boolean;
  is_liquidation: boolean;
  timestamp: number;
}

export type KlineInterval = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';

export interface KlineBar {
  symbol: string;
  market_type: MarketType;
  interval: KlineInterval;
  open_time: number;
  close_time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quote_volume: number;
  taker_buy_quote: number;
  is_closed?: boolean;
}

export interface PriceBucketIncrementRow {
  symbol: string;
  hour_ts: number;
  price_bin: number;
  bin_size: number;
  long_open_usd: number;
  short_open_usd: number;
  long_close_usd: number;
  short_close_usd: number;
  spot_buy_usd: number;
  spot_sell_usd: number;
  liq_long_usd: number;
  liq_short_usd: number;
}

export interface AggregatedPriceBucket {
  price_bin: number;
  bin_size: number;
  long_open_usd: number;
  short_open_usd: number;
  long_close_usd: number;
  short_close_usd: number;
  spot_buy_usd: number;
  spot_sell_usd: number;
  liq_long_usd: number;
  liq_short_usd: number;
}

export type WallStatus = 'CONFIRMED_WALL' | 'ICEBERG' | 'CANDIDATE' | 'SPOOF_PULLED';

export interface OrderbookWallState {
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
  status: WallStatus;
}

export interface MicrostructureSnapshot {
  mid_price: number;
  vamp_price: number;
  vamp_bias_bps: number;
  obi_top20: number;
  active_walls: OrderbookWallState[];
  recent_spoofs: OrderbookWallState[];
}

export type AlgoPatternType = 'TWAP_BUY' | 'TWAP_SELL' | 'WASH_TRADING' | 'NORMAL';

export interface AlgoFootprintState {
  pattern_type: AlgoPatternType;
  confidence: number;
  interval_regularity: number;
  lot_clustering: number;
  dominant_lot_size: number;
  summary_text: string;
}

export type WhaleActionType =
  | 'HOLD'
  | 'NEW_OPEN'
  | 'ADD_POS'
  | 'REDUCE_POS'
  | 'REVERSE_POS'
  | 'CLOSE_ALL';

export interface WhalePositionRecord {
  address: string;
  label: string;
  win_rate: number;
  symbol: string;
  side: 'LONG' | 'SHORT';
  leverage: number;
  position_size: number;
  position_usd: number;
  entry_price: number;
  liquidation_price: number | null;
  unrealized_pnl: number;
  latest_action: WhaleActionType;
  updated_at: number;
}

export interface WhaleDeltaEvent {
  id: string;
  address: string;
  label: string;
  symbol: string;
  action: Exclude<WhaleActionType, 'HOLD'>;
  side: 'LONG' | 'SHORT';
  prev_usd: number;
  curr_usd: number;
  delta_usd: number;
  entry_price: number;
  mark_price: number;
  timestamp: number;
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

export interface TradingSignalRecord {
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

export interface HorizonVerdict {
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
  wall: OrderbookWallState | null;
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

export interface DualCvdAnalysisResult {
  series: DualCvdPoint[];
  divergence_type:
    | 'BULLISH_SPOT_ACCUMULATION'
    | 'BEARISH_PERP_BAIT'
    | 'SYNERGY_BULL_FLOW'
    | 'SYNERGY_BEAR_FLOW'
    | 'NEUTRAL';
  absorption_type: 'BULLISH_ABSORPTION' | 'BEARISH_ABSORPTION' | 'NONE';
  spot_net_delta: number;
  futures_net_delta: number;
  spot_imbalance_ratio?: number;
  futures_imbalance_ratio?: number;
  atr: number;
  sfp_signal: 'BULLISH_SFP_SWEEP' | 'BEARISH_SFP_SWEEP' | 'NONE';
  summary_text: string;
}

export type TrendRegimeType = 'BULL_TREND' | 'BEAR_TREND' | 'RANGE_CHOP';

export interface TrendStructureSnapshot {
  regime: TrendRegimeType;
  ema20: number;
  ema55: number;
  ema20_slope_pct: number;
  rsi14: number;
  efficiency_ratio: number;
  last_closed_bull_confirm: boolean;
  last_closed_bear_confirm: boolean;
  recent_swing_high: number;
  recent_swing_low: number;
  summary_label: string;
}

export type SignalOutcomeStatus =
  | 'HIT_TP2'
  | 'HIT_TP1'
  | 'IN_PROFIT'
  | 'PENDING_ENTRY'
  | 'STOPPED_OUT';

export interface OiSnapshotRow {
  symbol: string;
  timestamp: number;
  open_interest: number;
  open_interest_usd: number;
  funding_rate: number;
  long_short_ratio: number;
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
