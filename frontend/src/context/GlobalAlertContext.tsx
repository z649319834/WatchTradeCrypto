/**
 * 全局实时 WebSocket 总线与悬浮通知提醒框队列 Context
 * 核心特性：
 * 1. 维护全局唯一 WebSocket (/ws/stream)，支持断线自动退避重连与心跳保活；
 * 2. 高频成交流水 (trade_tick) 通过订阅回调按需节流分发，不引发全局组件树无效重渲染；
 * 3. 实时捕获【🐋 巨鲸加减仓异动】、【💥 大额主动买卖扫盘】、【⭐ 共振买卖信号】，
 *    执行 2.5s 同币种同类别防刷屏合并，同屏最多叠放 4 条悬浮提醒框，并保留历史抽屉与联动音效！
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useTradeSoundAlert, type SoundToneType } from '../hooks/useTradeSoundAlert';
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

export const GlobalAlertProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { alertPrefs, refreshIntervalMs } = useGlobalSettings();
  const { playSound } = useTradeSoundAlert();

  const [activeToasts, setActiveToasts] = useState<GlobalAlertNotification[]>([]);
  const [alertHistory, setAlertHistory] = useState<GlobalAlertNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState<number>(0);
  const [wsConnected, setWsConnected] = useState<boolean>(false);

  const alertPrefsRef = useRef(alertPrefs);
  alertPrefsRef.current = alertPrefs;

  // 高频流水缓冲池与订阅者集合（彻底隔离全局重渲染）
  const tickBufferRef = useRef<ClusteredTradeItem[]>([]);
  const tickSubscribersRef = useRef<Set<TradeTickSubscriber>>(new Set());

  const subscribeTradeTicks = useCallback((listener: TradeTickSubscriber) => {
    tickSubscribersRef.current.add(listener);
    return () => {
      tickSubscribersRef.current.delete(listener);
    };
  }, []);

  // 根据用户顶栏选择的刷新间隔批量冲刷高频流水缓冲池
  useEffect(() => {
    if (refreshIntervalMs === 0) return; // 手动刷新模式下不自动刷流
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

  const pushNotification = useCallback(
    (incoming: GlobalAlertNotification, soundTone?: SoundToneType, isGradeA = true) => {
      setActiveToasts((prev) => {
        // 2.5秒内若已有同币种同类别的弹窗，直接合并计数避免刷屏遮挡视线
        const existingIdx = prev.findIndex(
          (item) =>
            item.category === incoming.category &&
            item.symbol === incoming.symbol &&
            item.accent === incoming.accent &&
            incoming.timestamp - item.timestamp <= 2500
        );
        if (existingIdx >= 0) {
          const updated = [...prev];
          const target = updated[existingIdx];
          updated[existingIdx] = {
            ...incoming,
            id: target.id,
            count: target.count + 1,
          };
          return updated;
        }
        return [incoming, ...prev].slice(0, 4);
      });

      setAlertHistory((prev) => [incoming, ...prev].slice(0, 60));
      setUnreadCount((c) => c + 1);

      const prefs = alertPrefsRef.current;
      if (prefs.soundEnabled && soundTone) {
        if (!prefs.onlyGradeASound || isGradeA) {
          playSound(soundTone, false);
        }
      }
    },
    [playSound]
  );

  // 建立常驻 WebSocket 监听与指数退避重连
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
          } else if (msg.type === 'whale_delta_alert' && msg.data && prefs.whaleToastEnabled) {
            const d = msg.data as WhaleDeltaItem;
            const actionStr = formatWhaleAction(d.action);
            const dirStr = d.side === 'LONG' ? '多单' : '空单';
            pushNotification(
              {
                id: d.id || `wh_${Date.now()}`,
                category: 'WHALE_DELTA',
                symbol: d.symbol,
                title: `🐋 ${d.symbol} 实名巨鲸调仓异动`,
                detail: `${d.label} (${shortenAddress(d.address)}) ${actionStr}${dirStr} ${formatUsdCompact(d.delta_usd, true)} · 均价 $${formatCryptoPrice(d.entry_price)}`,
                accent: 'whale',
                targetRoute: '/whales',
                count: 1,
                timestamp: d.timestamp || Date.now(),
              },
              'whale',
              true
            );
          } else if (msg.type === 'large_trade_alert' && msg.data && prefs.largeTradeToastEnabled) {
            const t = msg.data as ClusteredTradeItem;
            const isBuy = t.side === 'BUY';
            const mktLabel = t.market_type === 'spot' ? '现货' : '合约';
            const actionDesc = t.is_liquidation
              ? isBuy
                ? '空单强平爆仓'
                : '多单强平爆仓'
              : isBuy
                ? `${mktLabel}大额主动扫买`
                : `${mktLabel}大额主动砸卖`;
            pushNotification(
              {
                id: t.id || `lt_${Date.now()}`,
                category: 'LARGE_TRADE',
                symbol: t.symbol,
                title: `${isBuy ? '🟢' : '🔴'} ${t.symbol} ${actionDesc}`,
                detail: `成交总额 ${formatUsdCompact(t.quote_volume)} @ $${formatCryptoPrice(t.price)} (聚簇 ${t.trade_count} 笔)`,
                accent: isBuy ? 'long' : 'short',
                targetRoute: '/trade-flow',
                count: 1,
                timestamp: t.timestamp || Date.now(),
              },
              isBuy ? 'buy' : 'sell',
              false
            );
          } else if (msg.type === 'signal_alert' && msg.data && prefs.signalToastEnabled) {
            const s = msg.data as TradingSignalItem;
            const isLong = s.direction === 'LONG';
            const hz = s.horizon === 'LONG_TERM' ? '长线天级' : '短线分钟级';
            pushNotification(
              {
                id: s.id || `sig_${Date.now()}`,
                category: 'RESONANCE_SIGNAL',
                symbol: s.symbol,
                title: `${s.grade === 'A' ? '⭐ A级强共振' : '📌 B级信号'} · ${s.symbol} ${hz}${isLong ? '做多' : '做空'}`,
                detail: `得分 ${s.total_score}/100 · 建仓 $${formatCryptoPrice(s.entry_low)}~${formatCryptoPrice(s.entry_high)} · 止损 $${formatCryptoPrice(s.stop_loss)}`,
                accent: s.grade === 'A' ? 'gold' : isLong ? 'long' : 'short',
                targetRoute: '/signals',
                count: 1,
                timestamp: s.created_at || Date.now(),
              },
              isLong ? 'buy' : 'sell',
              s.grade === 'A'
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

    connect();

    return () => {
      unmounted = true;
      if (pingTimer) window.clearInterval(pingTimer);
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [pushNotification]);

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
      playSound(tone, true);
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
