/**
 * Hyperliquid 链上实名聪明钱巨鲸实时仓位追踪器
 * 严格使用 100% 链上真实持仓快照，移除旧版任何伪造模拟巨鲸逻辑
 */
import crypto from 'node:crypto';
import { configManager } from '../config/configManager.js';
import { marketRepo } from '../storage/repositories.js';
import type { WhaleDeltaEvent, WhalePositionRecord } from '../types/domain.js';
import { fetchJson } from './httpClient.js';
import { priceOracle } from './priceOracle.js';

interface HyperliquidClearinghouseState {
  assetPositions?: Array<{
    position?: {
      coin?: string;
      szi?: string;
      positionValue?: string;
      entryPx?: string;
      liquidationPx?: string | null;
      unrealizedPnl?: string;
      leverage?: { value?: number } | number;
    };
  }>;
}

function mapHyperliquidCoinToSymbol(coinRaw: string, watchedSet: Set<string>): string | null {
  const upper = coinRaw.trim().toUpperCase();
  const direct = `${upper}USDT`;
  if (watchedSet.has(direct)) return direct;
  // Hyperliquid 千倍币前缀兼容: kPEPE -> PEPEUSDT, kBONK -> BONKUSDT, kSHIB -> SHIBUSDT
  if (upper.startsWith('K') && upper.length > 2) {
    const stripped = `${upper.slice(1)}USDT`;
    if (watchedSet.has(stripped)) return stripped;
  }
  return null;
}

export class HyperliquidWhaleTracker {
  private prevWhales = new Map<
    string,
    { side: 'LONG' | 'SHORT'; posUsd: number; entryPx: number; label: string; symbol: string; address: string }
  >();

  public async pollOnce(
    onDeltaAlert: (delta: WhaleDeltaEvent) => void
  ): Promise<void> {
    const cfg = configManager.getConfig();
    if (!cfg.collector.enable_hyperliquid_whales) return;

    const hlApi = cfg.collector.hyperliquid_info_api || 'https://api.hyperliquid.xyz/info';
    const tracked = cfg.whale_tracker.tracked_addresses || [];
    const minPosUsd = Number(cfg.whale_tracker.min_position_usd || 100000);
    const minDeltaUsd = Number(cfg.whale_tracker.min_delta_alert_usd || 100000);
    const watchedSymbols = new Set(configManager.getSymbols());
    const nowMs = Date.now();

    const newPositions: WhalePositionRecord[] = [];
    const newDeltas: WhaleDeltaEvent[] = [];
    const polledAddresses: string[] = [];

    await Promise.all(
      tracked.map(async (item) => {
        const addr = String(item.address || '').trim();
        const label = String(item.label || '链上实名巨鲸');
        const winRate = Number(item.win_rate || 0.75);
        if (!addr) return;

        const res = await fetchJson<HyperliquidClearinghouseState>(
          hlApi,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'clearinghouseState', user: addr }),
          },
          8000
        );

        if (!res.ok || !res.data) return;
        polledAddresses.push(addr);

        const activeSymbolsForAddr = new Set<string>();
        const assetPositions = res.data.assetPositions || [];

        for (const ap of assetPositions) {
          const pos = ap.position;
          if (!pos?.coin) continue;
          const sym = mapHyperliquidCoinToSymbol(pos.coin, watchedSymbols);
          if (!sym) continue;

          const rawSzi = Number(pos.szi || 0);
          const posUsd = Math.abs(Number(pos.positionValue || 0));
          if (Math.abs(rawSzi) <= 1e-9 || posUsd < minPosUsd * 0.2) continue;

          activeSymbolsForAddr.add(sym);
          const side: 'LONG' | 'SHORT' = rawSzi > 0 ? 'LONG' : 'SHORT';
          const entryPx = Number(pos.entryPx || 0);
          const liqPx = pos.liquidationPx ? Number(pos.liquidationPx) : null;
          const upnl = Number(pos.unrealizedPnl || 0);
          const lev =
            typeof pos.leverage === 'object' && pos.leverage !== null
              ? Number(pos.leverage.value || 5)
              : Number(pos.leverage || 5);
          const markP = priceOracle.getPrice(sym) || entryPx;

          const prevKey = `${addr.toLowerCase()}:${sym}`;
          const prev = this.prevWhales.get(prevKey);
          let latestAction: WhalePositionRecord['latest_action'] = 'HOLD';

          if (!prev) {
            this.prevWhales.set(prevKey, { side, posUsd, entryPx, label, symbol: sym, address: addr });
          } else {
            const diffUsd = posUsd - prev.posUsd;
            let deltaVal = 0;
            if (prev.side !== side) {
              latestAction = 'REVERSE_POS';
              deltaVal = posUsd;
            } else if (prev.posUsd <= 1000 && posUsd >= minDeltaUsd) {
              latestAction = 'NEW_OPEN';
              deltaVal = posUsd;
            } else if (diffUsd >= minDeltaUsd) {
              latestAction = 'ADD_POS';
              deltaVal = diffUsd;
            } else if (diffUsd <= -minDeltaUsd) {
              latestAction = 'REDUCE_POS';
              deltaVal = diffUsd;
            }

            if (latestAction !== 'HOLD') {
              this.prevWhales.set(prevKey, { side, posUsd, entryPx, label, symbol: sym, address: addr });
              const evt: WhaleDeltaEvent = {
                id: `wh_${sym}_${nowMs}_${crypto.randomUUID().slice(0, 6)}`,
                address: addr,
                label,
                symbol: sym,
                action: latestAction,
                side,
                prev_usd: Number(prev.posUsd.toFixed(2)),
                curr_usd: Number(posUsd.toFixed(2)),
                delta_usd: Number(deltaVal.toFixed(2)),
                entry_price: entryPx,
                mark_price: markP,
                timestamp: nowMs,
              };
              newDeltas.push(evt);
              onDeltaAlert(evt);
            }
          }

          newPositions.push({
            address: addr,
            label,
            win_rate: winRate,
            symbol: sym,
            side,
            leverage: lev,
            position_size: Number(Math.abs(rawSzi).toFixed(4)),
            position_usd: Number(posUsd.toFixed(2)),
            entry_price: entryPx,
            liquidation_price: liqPx,
            unrealized_pnl: Number(upnl.toFixed(2)),
            latest_action: latestAction,
            updated_at: nowMs,
          });
        }

        // 检测已追踪仓位是否刚刚清仓 (CLOSE_ALL)
        for (const sym of watchedSymbols) {
          const prevKey = `${addr.toLowerCase()}:${sym}`;
          const prev = this.prevWhales.get(prevKey);
          if (prev && prev.posUsd >= minDeltaUsd && !activeSymbolsForAddr.has(sym)) {
            this.prevWhales.delete(prevKey);
            const markP = priceOracle.getPrice(sym) || prev.entryPx;
            const closeEvt: WhaleDeltaEvent = {
              id: `wh_${sym}_${nowMs}_${crypto.randomUUID().slice(0, 6)}`,
              address: addr,
              label,
              symbol: sym,
              action: 'CLOSE_ALL',
              side: prev.side,
              prev_usd: Number(prev.posUsd.toFixed(2)),
              curr_usd: 0,
              delta_usd: Number((-prev.posUsd).toFixed(2)),
              entry_price: prev.entryPx,
              mark_price: markP,
              timestamp: nowMs,
            };
            newDeltas.push(closeEvt);
            onDeltaAlert(closeEvt);
          }
        }
      })
    );

    if (polledAddresses.length > 0) {
      marketRepo.replacePolledWhalePositionsAndSaveDeltas(polledAddresses, newPositions, newDeltas);
    }
  }
}

export const whaleTracker = new HyperliquidWhaleTracker();
