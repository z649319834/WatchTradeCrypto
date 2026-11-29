/**
 * 数据仓储读写封装模块 (better-sqlite3 预编译事务加速)
 */
import type Database from 'better-sqlite3';
import { dbManager, DatabaseManager } from './dbManager.js';
import type {
  AggregatedPriceBucket,
  ClusteredTradeEvent,
  DimensionBreakdown,
  KlineBar,
  MarketType,
  OiSnapshotRow,
  PriceBucketIncrementRow,
  TradingSignalRecord,
  WhaleDeltaEvent,
  WhalePositionRecord,
} from '../types/domain.js';

const EMPTY_BREAKDOWN: DimensionBreakdown = {
  location_score: 0,
  location_reason: '',
  position_score: 0,
  position_reason: '',
  flow_cvd_score: 0,
  flow_cvd_reason: '',
  trigger_score: 0,
  trigger_reason: '',
  wash_penalty: 0,
  wash_warning: '',
};

export class MarketRepository {
  private readonly db: Database.Database;

  constructor(manager: DatabaseManager = dbManager) {
    this.db = manager.db;
  }

  public upsertKlines(bars: KlineBar[]): void {
    if (!bars.length) return;
    const stmt = this.db.prepare(`
      INSERT INTO klines (
        symbol, market_type, interval, open_time, close_time,
        open, high, low, close, volume, quote_volume, taker_buy_quote
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, market_type, interval, open_time) DO UPDATE SET
        close_time = excluded.close_time,
        high = MAX(klines.high, excluded.high),
        low = MIN(klines.low, excluded.low),
        close = excluded.close,
        volume = excluded.volume,
        quote_volume = excluded.quote_volume,
        taker_buy_quote = excluded.taker_buy_quote
    `);

    const tx = this.db.transaction((items: KlineBar[]) => {
      for (const b of items) {
        stmt.run(
          b.symbol.toUpperCase(),
          b.market_type,
          b.interval,
          b.open_time,
          b.close_time,
          b.open,
          b.high,
          b.low,
          b.close,
          b.volume,
          b.quote_volume,
          b.taker_buy_quote
        );
      }
    });
    tx(bars);
  }

  public getKlines(
    symbol: string,
    interval: string = '5m',
    marketType: MarketType = 'futures',
    limit = 300
  ): KlineBar[] {
    const rows = this.db
      .prepare(
        `
        SELECT symbol, market_type, interval, open_time, close_time,
               open, high, low, close, volume, quote_volume, taker_buy_quote
        FROM klines
        WHERE symbol = ? AND market_type = ? AND interval = ?
        ORDER BY open_time DESC
        LIMIT ?
        `
      )
      .all(symbol.toUpperCase(), marketType, interval, limit) as KlineBar[];
    return rows.reverse();
  }

  /**
   * 原子替换某币种单周期的 K 线序列，防止切换交易所时不同源 K 线时间戳错位或毛刺混杂
   */
  public replaceIntervalKlines(
    symbol: string,
    marketType: MarketType,
    interval: string,
    bars: KlineBar[]
  ): void {
    if (!bars.length) return;
    const sym = symbol.toUpperCase();
    const delStmt = this.db.prepare(
      'DELETE FROM klines WHERE symbol = ? AND market_type = ? AND interval = ?'
    );
    const insStmt = this.db.prepare(`
      INSERT OR REPLACE INTO klines (
        symbol, market_type, interval, open_time, close_time,
        open, high, low, close, volume, quote_volume, taker_buy_quote
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const tx = this.db.transaction((items: KlineBar[]) => {
      delStmt.run(sym, marketType, interval);
      for (const b of items) {
        insStmt.run(
          sym,
          marketType,
          interval,
          b.open_time,
          b.close_time,
          b.open,
          b.high,
          b.low,
          b.close,
          b.volume,
          b.quote_volume,
          b.taker_buy_quote
        );
      }
    });
    tx(bars);
  }

  public clearSymbolPriceBuckets(symbol: string): void {
    this.db
      .prepare('DELETE FROM price_buckets_hourly WHERE symbol = ?')
      .run(symbol.toUpperCase());
  }

  public flushBucketIncrements(rows: PriceBucketIncrementRow[]): void {
    if (!rows.length) return;
    const stmt = this.db.prepare(`
      INSERT INTO price_buckets_hourly (
        symbol, hour_ts, price_bin, bin_size,
        long_open_usd, short_open_usd, long_close_usd, short_close_usd,
        spot_buy_usd, spot_sell_usd, liq_long_usd, liq_short_usd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, hour_ts, price_bin) DO UPDATE SET
        long_open_usd = price_buckets_hourly.long_open_usd + excluded.long_open_usd,
        short_open_usd = price_buckets_hourly.short_open_usd + excluded.short_open_usd,
        long_close_usd = price_buckets_hourly.long_close_usd + excluded.long_close_usd,
        short_close_usd = price_buckets_hourly.short_close_usd + excluded.short_close_usd,
        spot_buy_usd = price_buckets_hourly.spot_buy_usd + excluded.spot_buy_usd,
        spot_sell_usd = price_buckets_hourly.spot_sell_usd + excluded.spot_sell_usd,
        liq_long_usd = price_buckets_hourly.liq_long_usd + excluded.liq_long_usd,
        liq_short_usd = price_buckets_hourly.liq_short_usd + excluded.liq_short_usd
    `);

    const tx = this.db.transaction((items: PriceBucketIncrementRow[]) => {
      for (const r of items) {
        stmt.run(
          r.symbol.toUpperCase(),
          r.hour_ts,
          r.price_bin,
          r.bin_size,
          r.long_open_usd,
          r.short_open_usd,
          r.long_close_usd,
          r.short_close_usd,
          r.spot_buy_usd,
          r.spot_sell_usd,
          r.liq_long_usd,
          r.liq_short_usd
        );
      }
    });
    tx(rows);
  }

  public queryPriceBuckets(symbol: string, sinceMs: number): AggregatedPriceBucket[] {
    return this.db
      .prepare(
        `
        SELECT price_bin,
               MAX(bin_size) AS bin_size,
               SUM(long_open_usd) AS long_open_usd,
               SUM(short_open_usd) AS short_open_usd,
               SUM(long_close_usd) AS long_close_usd,
               SUM(short_close_usd) AS short_close_usd,
               SUM(spot_buy_usd) AS spot_buy_usd,
               SUM(spot_sell_usd) AS spot_sell_usd,
               SUM(liq_long_usd) AS liq_long_usd,
               SUM(liq_short_usd) AS liq_short_usd
        FROM price_buckets_hourly
        WHERE symbol = ? AND hour_ts >= ?
        GROUP BY price_bin
        ORDER BY price_bin ASC
        `
      )
      .all(symbol.toUpperCase(), sinceMs) as AggregatedPriceBucket[];
  }

  public insertSignificantTrades(trades: ClusteredTradeEvent[]): void {
    if (!trades.length) return;
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO significant_trades (
        id, symbol, market_type, side, action_type, price, quantity,
        quote_volume, trade_count, slippage_ticks, is_whale_trade, is_liquidation, timestamp
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const tx = this.db.transaction((items: ClusteredTradeEvent[]) => {
      for (const t of items) {
        stmt.run(
          t.id,
          t.symbol.toUpperCase(),
          t.market_type,
          t.side,
          t.action_type,
          t.price,
          t.quantity,
          t.quote_volume,
          t.trade_count,
          t.slippage_ticks,
          t.is_whale_trade ? 1 : 0,
          t.is_liquidation ? 1 : 0,
          t.timestamp
        );
      }
    });
    tx(trades);
  }

  public getSignificantTrades(params: {
    symbol?: string | null;
    marketType?: string | null;
    onlyWhale?: boolean;
    onlyLiquidation?: boolean;
    minUsd?: number;
    limit?: number;
  }): ClusteredTradeEvent[] {
    const clauses: string[] = ['1=1'];
    const args: Array<string | number> = [];

    if (params.symbol) {
      clauses.push('symbol = ?');
      args.push(params.symbol.toUpperCase());
    }
    if (params.marketType === 'futures' || params.marketType === 'spot') {
      clauses.push('market_type = ?');
      args.push(params.marketType);
    }
    if (params.onlyWhale) {
      clauses.push('is_whale_trade = 1');
    }
    if (params.onlyLiquidation) {
      clauses.push('is_liquidation = 1');
    }
    if (params.minUsd && params.minUsd > 0) {
      clauses.push('quote_volume >= ?');
      args.push(params.minUsd);
    }
    args.push(params.limit ?? 200);

    const rows = this.db
      .prepare(
        `
        SELECT id, symbol, market_type, side, action_type, price, quantity,
               quote_volume, trade_count, slippage_ticks, is_whale_trade, is_liquidation, timestamp
        FROM significant_trades
        WHERE ${clauses.join(' AND ')}
        ORDER BY timestamp DESC
        LIMIT ?
        `
      )
      .all(...args) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      symbol: String(r.symbol),
      market_type: r.market_type as MarketType,
      side: r.side as 'BUY' | 'SELL',
      action_type: r.action_type as ClusteredTradeEvent['action_type'],
      price: Number(r.price),
      quantity: Number(r.quantity),
      quote_volume: Number(r.quote_volume),
      trade_count: Number(r.trade_count),
      slippage_ticks: Number(r.slippage_ticks),
      is_whale_trade: Boolean(r.is_whale_trade),
      is_liquidation: Boolean(r.is_liquidation),
      timestamp: Number(r.timestamp),
    }));
  }

  public insertOiSnapshot(
    symbol: string,
    timestamp: number,
    oi: number,
    oiUsd: number,
    fundingRate: number,
    lsRatio = 1.0
  ): void {
    this.db
      .prepare(
        `
        INSERT OR REPLACE INTO oi_snapshots (
          symbol, timestamp, open_interest, open_interest_usd, funding_rate, long_short_ratio
        ) VALUES (?, ?, ?, ?, ?, ?)
        `
      )
      .run(symbol.toUpperCase(), timestamp, oi, oiUsd, fundingRate, lsRatio);
  }

  public getOiSeries(symbol: string, limit = 120): OiSnapshotRow[] {
    const rows = this.db
      .prepare(
        `
        SELECT symbol, timestamp, open_interest, open_interest_usd, funding_rate, long_short_ratio
        FROM oi_snapshots
        WHERE symbol = ?
        ORDER BY timestamp DESC
        LIMIT ?
        `
      )
      .all(symbol.toUpperCase(), limit) as OiSnapshotRow[];
    return rows.reverse();
  }

  public replacePolledWhalePositionsAndSaveDeltas(
    polledAddresses: string[],
    positions: WhalePositionRecord[],
    deltas: WhaleDeltaEvent[]
  ): void {
    const deleteAddrStmt = this.db.prepare('DELETE FROM whale_positions WHERE address = ?');
    const posStmt = this.db.prepare(`
      INSERT INTO whale_positions (
        address, symbol, label, win_rate, side, leverage, position_size,
        position_usd, entry_price, liquidation_price, unrealized_pnl, latest_action, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(address, symbol) DO UPDATE SET
        label = excluded.label,
        win_rate = excluded.win_rate,
        side = excluded.side,
        leverage = excluded.leverage,
        position_size = excluded.position_size,
        position_usd = excluded.position_usd,
        entry_price = excluded.entry_price,
        liquidation_price = excluded.liquidation_price,
        unrealized_pnl = excluded.unrealized_pnl,
        latest_action = excluded.latest_action,
        updated_at = excluded.updated_at
    `);

    const deltaStmt = this.db.prepare(`
      INSERT OR IGNORE INTO whale_deltas (
        id, address, label, symbol, action, side, prev_usd, curr_usd,
        delta_usd, entry_price, mark_price, timestamp
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const tx = this.db.transaction(() => {
      for (const addr of polledAddresses) {
        deleteAddrStmt.run(addr);
      }
      for (const p of positions) {
        posStmt.run(
          p.address,
          p.symbol.toUpperCase(),
          p.label,
          p.win_rate,
          p.side,
          p.leverage,
          p.position_size,
          p.position_usd,
          p.entry_price,
          p.liquidation_price,
          p.unrealized_pnl,
          p.latest_action,
          p.updated_at
        );
      }
      for (const d of deltas) {
        deltaStmt.run(
          d.id,
          d.address,
          d.label,
          d.symbol.toUpperCase(),
          d.action,
          d.side,
          d.prev_usd,
          d.curr_usd,
          d.delta_usd,
          d.entry_price,
          d.mark_price,
          d.timestamp
        );
      }
    });
    tx();
  }

  public getWhalePositions(symbol?: string | null): WhalePositionRecord[] {
    if (symbol) {
      return this.db
        .prepare(
          'SELECT * FROM whale_positions WHERE symbol = ? AND position_usd > 0 ORDER BY position_usd DESC'
        )
        .all(symbol.toUpperCase()) as WhalePositionRecord[];
    }
    return this.db
      .prepare('SELECT * FROM whale_positions WHERE position_usd > 0 ORDER BY position_usd DESC')
      .all() as WhalePositionRecord[];
  }

  public getWhaleDeltas(
    symbol?: string | null,
    address?: string | null,
    limit = 120
  ): WhaleDeltaEvent[] {
    const clauses: string[] = ['1=1'];
    const args: Array<string | number> = [];
    if (symbol) {
      clauses.push('symbol = ?');
      args.push(symbol.toUpperCase());
    }
    if (address) {
      clauses.push('address = ?');
      args.push(address);
    }
    args.push(limit);

    return this.db
      .prepare(
        `SELECT * FROM whale_deltas WHERE ${clauses.join(' AND ')} ORDER BY timestamp DESC LIMIT ?`
      )
      .all(...args) as WhaleDeltaEvent[];
  }

  public insertSignal(signal: TradingSignalRecord): void {
    const breakdownStr = JSON.stringify(signal.breakdown);
    this.db
      .prepare(
        `
        INSERT OR REPLACE INTO trading_signals (
          id, symbol, horizon, grade, direction, total_score, trigger_price,
          entry_low, entry_high, stop_loss, take_profit_1, take_profit_2,
          risk_reward, summary, breakdown_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
      )
      .run(
        signal.id,
        signal.symbol.toUpperCase(),
        signal.horizon,
        signal.grade,
        signal.direction,
        signal.total_score,
        signal.trigger_price,
        signal.entry_low,
        signal.entry_high,
        signal.stop_loss,
        signal.take_profit_1,
        signal.take_profit_2,
        signal.risk_reward,
        signal.summary,
        breakdownStr,
        signal.created_at
      );
  }

  public getSignals(params: {
    symbol?: string | null;
    horizon?: string | null;
    grade?: string | null;
    direction?: string | null;
    limit?: number;
  }): TradingSignalRecord[] {
    const clauses: string[] = ['1=1'];
    const args: Array<string | number> = [];
    if (params.symbol) {
      clauses.push('symbol = ?');
      args.push(params.symbol.toUpperCase());
    }
    if (params.horizon === 'LONG_TERM' || params.horizon === 'SHORT_TERM') {
      clauses.push('horizon = ?');
      args.push(params.horizon);
    }
    if (params.grade === 'A' || params.grade === 'B') {
      clauses.push('grade = ?');
      args.push(params.grade);
    }
    if (params.direction === 'LONG' || params.direction === 'SHORT') {
      clauses.push('direction = ?');
      args.push(params.direction);
    }
    args.push(params.limit ?? 150);

    const rows = this.db
      .prepare(
        `SELECT * FROM trading_signals WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`
      )
      .all(...args) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      let parsedBreakdown = EMPTY_BREAKDOWN;
      try {
        parsedBreakdown = JSON.parse(String(r.breakdown_json || '{}')) as DimensionBreakdown;
      } catch {
        parsedBreakdown = EMPTY_BREAKDOWN;
      }
      return {
        id: String(r.id),
        symbol: String(r.symbol),
        horizon: r.horizon as TradingSignalRecord['horizon'],
        grade: r.grade as 'A' | 'B',
        direction: r.direction as 'LONG' | 'SHORT',
        total_score: Number(r.total_score),
        trigger_price: Number(r.trigger_price),
        entry_low: Number(r.entry_low),
        entry_high: Number(r.entry_high),
        stop_loss: Number(r.stop_loss),
        take_profit_1: Number(r.take_profit_1),
        take_profit_2: Number(r.take_profit_2),
        risk_reward: Number(r.risk_reward),
        summary: String(r.summary),
        breakdown: parsedBreakdown,
        created_at: Number(r.created_at),
      };
    });
  }
}

export const marketRepo = new MarketRepository();
