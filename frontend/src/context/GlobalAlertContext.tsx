/**
 * 全局实时 WebSocket 总线与顶部滚动播报队列 Context
 * 核心特性：
 * 1. 维护全局唯一 WebSocket (/ws/stream)，断线自动重连与心跳保活；
 * 2. 启动时预载最新真实巨鲸异动、A/B级信号与大额扫单填充顶部跑马灯轮播池，实时新事件自动置顶汇入滚动流；
 * 3. 支持总开关 (toastEnabled) 一键显隐滚动播报条，并独立驱动 8 类高辨识度交易合成音效。
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useTradeSoundAlert, type SoundToneType } from '../hooks/useTradeSoundAlert';
import { apiClient } from '../services/apiClient';
import type {
  ClusteredTradeItem,
  GlobalAlertNotification,
  TradingSignalItem,
  WhaleDeltaItem,
} from '../types/market';
import { formatCryptoPrice, formatUsdCompact, formatWhaleAction, shortenAddress } from '../utils/formatters';
import { useGlobalSettings } from './GlobalSettingsContext';

type TradeTickSubscriber = (batch: ClusteredTradeItem[]) => void;

interface GlobalAlertContextValue {
  activeToasts: GlobalAlertNotification[];
  alertHistory: GlobalAlertNotification[];
  unreadCount: number;
  wsConnected: boolean;
  dismissToast: (id: string) => void;
  clearAllToasts: () => void;
  markAllRead: () => void;
  subscribeTradeTicks: (listener: TradeTickSubscriber) => () => void;
  playPreviewSound: (tone: SoundToneType) => void;
}

const GlobalAlertContext = createContext<GlobalAlertContextValue | null>(null);

function shortCoin(symbol: string): string {
  return String(symbol || '').toUpperCase().replace(/USDT$/, '');
}

function conciseWhaleVerb(action: string): string {
  switch (action) {
    case 'NEW_OPEN':
      return '新建';
    case 'ADD_POS':
      return '加仓';
    case 'REDUCE_POS':
      return '减仓';
    case 'REVERSE_POS':
      return '反手';
    case 'CLOSE_ALL':
      return '清仓';
    default:
      return '重仓';
  }
}

export const GlobalAlertProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { activeSymbol, alertPrefs, refreshIntervalMs } = useGlobalSettings();
  const { playSound } = useTradeSoundAlert();

  const [activeToasts, setActiveToasts] = useState<GlobalAlertNotification[]>([]);
  const [alertHistory, setAlertHistory] = useState<GlobalAlertNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState<number>(0);
  const [wsConnected, setWsConnected] = useState<boolean>(false);

  const alertPrefsRef = useRef(alertPrefs);
  alertPrefsRef.current = alertPrefs;
  const seededRef = useRef(false);

  // 首次挂载拉取近期真实大单/巨鲸/信号种子数据，使滚动播报栏开箱即展示真实盘面要闻
  useEffect(() => {
    if (seededRef.current) return;
    seededRef.current = true;

    (async () => {
      try {
        const [whalesRes, sigRes, flowRes] = await Promise.all([
          apiClient.getWhaleTracker('ALL').catch(() => null),
          apiClient.getSignalsDashboard({ symbol: activeSymbol, scope: 'ALL' }).catch(() => null),
          apiClient.getTradeFlowData({ symbol: activeSymbol, onlyWhale: true }).catch(() => null),
        ]);

        const seeds: GlobalAlertNotification[] = [];

        for (const s of (sigRes?.signals || []).slice(0, 3)) {
          const isLong = s.direction === 'LONG';
          const hz = s.horizon === 'LONG_TERM' ? '长线' : '短线';
          const coin = shortCoin(s.symbol);
          seeds.push({
            id: s.id,
            category: 'RESONANCE_SIGNAL',
            symbol: s.symbol,
            title: `${s.grade === 'A' ? '⭐' : '📌'} ${coin}${hz}${isLong ? '做多' : '做空'}信号`,
            detail: `${s.grade}级 ${s.total_score}分 · 建仓 $${formatCryptoPrice(s.entry_low)}~${formatCryptoPrice(s.entry_high)}`,
            accent: s.grade === 'A' ? 'gold' : isLong ? 'long' : 'short',
            targetRoute: '/signals',
            count: 1,
            timestamp: s.created_at,
          });
        }

        for (const p of (whalesRes?.positions || []).slice(0, 3)) {
          const coin = shortCoin(p.symbol);
          seeds.push({
            id: `wh_pos_${p.address}_${p.symbol}`,
            category: 'WHALE_DELTA',
            symbol: p.symbol,
            title: `🐋 ${coin}巨鲸${conciseWhaleVerb(p.latest_action)}${p.side === 'LONG' ? '多单' : '空单'}`,
            detail: `${p.label} · 仓位 ${formatUsdCompact(p.position_usd)} @ $${formatCryptoPrice(p.entry_price)}`,
            accent: 'whale',
            targetRoute: '/whales',
            count: 1,
            timestamp: p.updated_at,
          });
        }

        for (const t of (flowRes?.trades || []).slice(0, 3)) {
          const isBuy = t.side === 'BUY';
          const coin = shortCoin(t.symbol);
          const mkt = t.market_type === 'spot' ? '现货' : '合约';
          const headline = t.is_liquidation
            ? `💥 ${coin}${isBuy ? '空单' : '多单'}强平爆仓`
            : `${isBuy ? '🔴' : '🟢'} ${coin}${mkt}大额${isBuy ? '买入' : '卖出'}`;
          seeds.push({
            id: t.id,
            category: 'LARGE_TRADE',
            symbol: t.symbol,
            title: headline,
            detail: `${formatUsdCompact(t.quote_volume)} @ $${formatCryptoPrice(t.price)}`,
            accent: isBuy ? 'long' : 'short',
            targetRoute: '/trade-flow',
            count: 1,
            timestamp: t.timestamp,
          });
        }

        if (seeds.length > 0) {
          seeds.sort((a, b) => b.timestamp - a.timestamp);
          const topSeeds = seeds.slice(0, 8);
          // 仅预载至控制面板历史记录中；顶部实时播报栏默认留空，只展示打开页面后新触发的实时异动
          setAlertHistory((prev) => (prev.length > 0 ? prev : topSeeds));
        }
      } catch {
        // 忽略预载异常
      }
    })();
  }, [activeSymbol]);

  const tickBufferRef = useRef<ClusteredTradeItem[]>([]);
  const tickSubscribersRef = useRef<Set<TradeTickSubscriber>>(new Set());

  const subscribeTradeTicks = useCallback((listener: TradeTickSubscriber) => {
    tickSubscribersRef.current.add(listener);
    return () => {
      tickSubscribersRef.current.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (refreshIntervalMs === 0) return;
    const flushMs = Math.max(250, Math.min(refreshIntervalMs, 2000));
    const timer = window.setInterval(() => {
      if (tickBufferRef.current.length > 0 && tickSubscribersRef.current.size > 0) {
        const batch = tickBufferRef.current.splice(0, 80);
        tickSubscribersRef.current.forEach((fn) => fn(batch));
      } else {
        tickBufferRef.current = [];
      }
    }, flushMs);
    return () => window.clearInterval(timer);
  }, [refreshIntervalMs]);

  const dispatchAlertEvent = useCallback(
    (
      incoming: GlobalAlertNotification,
      opts: {
        categoryToastAllowed: boolean;
        soundTone?: SoundToneType;
        isHighPrioritySound?: boolean;
      }
    ) => {
      const prefs = alertPrefsRef.current;

      setAlertHistory((prev) => [incoming, ...prev].slice(0, 60));
      setUnreadCount((c) => c + 1);

      if (prefs.toastEnabled && opts.categoryToastAllowed) {
        setActiveToasts((prev) => {
          const existingIdx = prev.findIndex(
            (item) =>
              item.category === incoming.category &&
              item.symbol === incoming.symbol &&
              item.accent === incoming.accent &&
              incoming.timestamp - item.timestamp <= 3000
          );
          if (existingIdx >= 0) {
            const target = prev[existingIdx];
            const mergedItem: GlobalAlertNotification = {
              ...incoming,
              id: target.id,
              count: target.count + 1,
            };
            const rest = prev.filter((_, idx) => idx !== existingIdx);
            return [mergedItem, ...rest].slice(0, 6);
          }
          // 始终将最新消息置顶在最左侧，最多保留 6 条，超出直接淘汰旧记录
          return [incoming, ...prev].slice(0, 6);
        });
      }

      if (prefs.soundEnabled && opts.soundTone) {
        if (!prefs.onlyGradeASound || opts.isHighPrioritySound) {
          playSound(opts.soundTone, prefs.soundVolume ?? 0.85, false);
        }
      }
    },
    [playSound]
  );

  useEffect(() => {
    let unmounted = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let delay = 1500;

    const connect = () => {
      if (unmounted) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/ws/stream`;
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        if (unmounted) return;
        setWsConnected(true);
        delay = 1500;
        pingTimer = window.setInterval(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send('ping');
          }
        }, 18000);
      };

      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          const prefs = alertPrefsRef.current;

          if (msg.type === 'trade_tick' && msg.data) {
            tickBufferRef.current.unshift(msg.data as ClusteredTradeItem);
            if (tickBufferRef.current.length > 150) {
              tickBufferRef.current.length = 150;
            }
          } else if (msg.type === 'ticker_update' && msg.data) {
            window.dispatchEvent(new CustomEvent('wtc:ticker_update', { detail: msg.data }));
          } else if (msg.type === 'whale_delta_alert' && msg.data) {
            const d = msg.data as WhaleDeltaItem;
            const actionStr = formatWhaleAction(d.action);
            const dirStr = d.side === 'LONG' ? '多单' : '空单';
            const coin = shortCoin(d.symbol);
            dispatchAlertEvent(
              {
                id: d.id || `wh_${Date.now()}`,
                category: 'WHALE_DELTA',
                symbol: d.symbol,
                title: `🐋 ${coin}巨鲸${conciseWhaleVerb(d.action)}${dirStr}`,
                detail: `${d.label} (${shortenAddress(d.address)}) ${actionStr}${dirStr} ${formatUsdCompact(d.delta_usd, true)} @ $${formatCryptoPrice(d.entry_price)}`,
                accent: 'whale',
                targetRoute: '/whales',
                count: 1,
                timestamp: d.timestamp || Date.now(),
              },
              {
                categoryToastAllowed: prefs.whaleToastEnabled,
                soundTone: 'whale',
                isHighPrioritySound: true,
              }
            );
          } else if (msg.type === 'large_trade_alert' && msg.data) {
            const t = msg.data as ClusteredTradeItem;
            const isBuy = t.side === 'BUY';
            const isSpot = t.market_type === 'spot';
            const mktLabel = isSpot ? '现货' : '合约';
            const coin = shortCoin(t.symbol);
            const headline = t.is_liquidation
              ? `💥 ${coin}${isBuy ? '空单' : '多单'}强平爆仓`
              : `${isBuy ? '🔴' : '🟢'} ${coin}${mktLabel}大额${isBuy ? '买入' : '卖出'}`;

            const tone: SoundToneType = t.is_liquidation
              ? 'liquidation'
              : isSpot
                ? isBuy
                  ? 'spot_buy'
                  : 'spot_sell'
                : isBuy
                  ? 'futures_buy'
                  : 'futures_sell';

            dispatchAlertEvent(
              {
                id: t.id || `lt_${Date.now()}`,
                category: 'LARGE_TRADE',
                symbol: t.symbol,
                title: headline,
                detail: `${formatUsdCompact(t.quote_volume)} @ $${formatCryptoPrice(t.price)} (合并${t.trade_count}笔)`,
                accent: isBuy ? 'long' : 'short',
                targetRoute: '/trade-flow',
                count: 1,
                timestamp: t.timestamp || Date.now(),
              },
              {
                categoryToastAllowed: prefs.largeTradeToastEnabled,
                soundTone: tone,
                isHighPrioritySound: t.is_liquidation,
              }
            );
          } else if (msg.type === 'signal_alert' && msg.data) {
            const s = msg.data as TradingSignalItem;
            const isLong = s.direction === 'LONG';
            const hz = s.horizon === 'LONG_TERM' ? '长线' : '短线';
            const coin = shortCoin(s.symbol);
            dispatchAlertEvent(
              {
                id: s.id || `sig_${Date.now()}`,
                category: 'RESONANCE_SIGNAL',
                symbol: s.symbol,
                title: `${s.grade === 'A' ? '⭐' : '📌'} ${coin}${hz}${isLong ? '做多' : '做空'}信号`,
                detail: `${s.grade}级 ${s.total_score}分 · 建仓 $${formatCryptoPrice(s.entry_low)}~${formatCryptoPrice(s.entry_high)}`,
                accent: s.grade === 'A' ? 'gold' : isLong ? 'long' : 'short',
                targetRoute: '/signals',
                count: 1,
                timestamp: s.created_at || Date.now(),
              },
              {
                categoryToastAllowed: prefs.signalToastEnabled,
                soundTone: isLong ? 'signal_long' : 'signal_short',
                isHighPrioritySound: s.grade === 'A',
              }
            );
          }
        } catch {
          // 忽略异常消息帧
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
        if (pingTimer) window.clearInterval(pingTimer);
        if (!unmounted) {
          reconnectTimer = window.setTimeout(connect, delay);
          delay = Math.min(15000, delay * 1.8);
        }
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    let initTimer: number | null = null;

    // 延迟 50ms 建连并在 CONNECTING 态安全关闭，彻底规避 React StrictMode 双挂载打断握手引发代理层 EPIPE
    initTimer = window.setTimeout(connect, 50);

    return () => {
      unmounted = true;
      if (initTimer) window.clearTimeout(initTimer);
      if (pingTimer) window.clearInterval(pingTimer);
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      if (ws) {
        if (ws.readyState === WebSocket.CONNECTING) {
          const pendingWs = ws;
          pendingWs.onopen = () => pendingWs.close();
          pendingWs.onerror = () => {};
        } else if (ws.readyState === WebSocket.OPEN) {
          ws.close();
        }
      }
    };
  }, [dispatchAlertEvent]);

  const dismissToast = useCallback((id: string) => {
    setActiveToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const clearAllToasts = useCallback(() => {
    setActiveToasts([]);
  }, []);

  const markAllRead = useCallback(() => {
    setUnreadCount(0);
  }, []);

  const playPreviewSound = useCallback(
    (tone: SoundToneType) => {
      playSound(tone, alertPrefsRef.current.soundVolume ?? 0.85, true);
    },
    [playSound]
  );

  const ctxVal = useMemo<GlobalAlertContextValue>(
    () => ({
      activeToasts,
      alertHistory,
      unreadCount,
      wsConnected,
      dismissToast,
      clearAllToasts,
      markAllRead,
      subscribeTradeTicks,
      playPreviewSound,
    }),
    [
      activeToasts,
      alertHistory,
      unreadCount,
      wsConnected,
      dismissToast,
      clearAllToasts,
      markAllRead,
      subscribeTradeTicks,
      playPreviewSound,
    ]
  );

  return <GlobalAlertContext.Provider value={ctxVal}>{children}</GlobalAlertContext.Provider>;
};

export function useGlobalAlerts(): GlobalAlertContextValue {
  const ctx = useContext(GlobalAlertContext);
  if (!ctx) {
    throw new Error('useGlobalAlerts 必须在 GlobalAlertProvider 内部调用');
  }
  return ctx;
}
