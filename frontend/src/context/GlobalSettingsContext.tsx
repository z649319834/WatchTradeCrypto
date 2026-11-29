/**
 * 全局应用设置与监控状态 Context
 * 统一承载顶栏控制项：
 * 1. 常驻监测币种列表动态增删与当前激活观察币种；
 * 2. 买卖信号与异动提示音开关、全局弹窗过滤开关；
 * 3. 自定义自动刷新时间间隔（实时流 / 3s / 5s / 15s / 30s / 手动刷新）；
 * 4. 7 天滚动存储健康度与连接延迟轮询。
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { apiClient } from '../services/apiClient';
import type {
  PriceChangeBasis,
  RefreshIntervalOption,
  SymbolTickerInfo,
  SystemStatusResponse,
} from '../types/market';

export interface AlertPreferences {
  toastEnabled: boolean;
  soundEnabled: boolean;
  soundVolume: number;
  onlyGradeASound: boolean;
  whaleToastEnabled: boolean;
  largeTradeToastEnabled: boolean;
  signalToastEnabled: boolean;
  changeBasis: PriceChangeBasis;
}

interface GlobalSettingsContextValue {
  symbols: string[];
  activeSymbol: string;
  setActiveSymbol: (sym: string) => void;
  tickersMap: Record<string, SymbolTickerInfo>;
  thresholdsMap: Record<string, number>;
  systemStatus: SystemStatusResponse | null;
  refreshIntervalMs: RefreshIntervalOption;
  setRefreshIntervalMs: (ms: RefreshIntervalOption) => void;
  manualRefreshVersion: number;
  triggerManualRefresh: () => void;
  alertPrefs: AlertPreferences;
  updateAlertPrefs: (patch: Partial<AlertPreferences>) => void;
  addMonitorSymbol: (sym: string) => Promise<void>;
  removeMonitorSymbol: (sym: string) => Promise<void>;
  updateSymbolLargeThreshold: (sym: string, usd: number) => Promise<void>;
  refreshSystemStatus: () => Promise<void>;
}

const STORAGE_PREFS_KEY = 'wtc_global_prefs_v1';

const GlobalSettingsContext = createContext<GlobalSettingsContextValue | null>(null);

export const GlobalSettingsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [symbols, setSymbols] = useState<string[]>(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT']);
  const [activeSymbol, setActiveSymbolState] = useState<string>('BTCUSDT');
  const [systemStatus, setSystemStatus] = useState<SystemStatusResponse | null>(null);
  const [refreshIntervalMs, setRefreshIntervalMs] = useState<RefreshIntervalOption>(3000);
  const [manualRefreshVersion, setManualRefreshVersion] = useState<number>(0);

  const [alertPrefs, setAlertPrefs] = useState<AlertPreferences>(() => {
    const defaults: AlertPreferences = {
      toastEnabled: true,
      soundEnabled: true,
      soundVolume: 0.85,
      onlyGradeASound: false,
      whaleToastEnabled: true,
      largeTradeToastEnabled: true,
      signalToastEnabled: true,
      changeBasis: 'UTC8',
    };
    try {
      const saved = localStorage.getItem(STORAGE_PREFS_KEY);
      if (saved) {
        return {
          ...defaults,
          ...JSON.parse(saved),
        };
      }
    } catch {
      // 忽略本地存储读取异常
    }
    return defaults;
  });

  const updateAlertPrefs = useCallback((patch: Partial<AlertPreferences>) => {
    setAlertPrefs((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem(STORAGE_PREFS_KEY, JSON.stringify(next));
      } catch {
        // 忽略写入异常
      }
      return next;
    });
  }, []);

  const refreshSystemStatus = useCallback(async () => {
    try {
      const status = await apiClient.getSystemStatus();
      setSystemStatus(status);
      if (status.symbols && status.symbols.length > 0) {
        setSymbols(status.symbols);
        setActiveSymbolState((curr) => (status.symbols.includes(curr) ? curr : status.symbols[0]));
      }
    } catch {
      // 后端尚未就绪时静默等待下次轮询
    }
  }, []);

  useEffect(() => {
    refreshSystemStatus();
    const timer = window.setInterval(refreshSystemStatus, 5000);
    const onTickerUpdate = (evt: Event) => {
      const tk = (evt as CustomEvent<SymbolTickerInfo>).detail;
      if (!tk?.symbol || !(tk.price > 0)) return;
      setSystemStatus((prev) => {
        if (!prev) return prev;
        const exists = prev.tickers.some((item) => item.symbol === tk.symbol);
        const nextTickers = exists
          ? prev.tickers.map((item) => (item.symbol === tk.symbol ? { ...item, ...tk } : item))
          : [...prev.tickers, tk];
        return { ...prev, tickers: nextTickers };
      });
    };
    window.addEventListener('wtc:ticker_update', onTickerUpdate);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('wtc:ticker_update', onTickerUpdate);
    };
  }, [refreshSystemStatus]);

  const setActiveSymbol = useCallback((sym: string) => {
    setActiveSymbolState(sym.toUpperCase());
  }, []);

  const triggerManualRefresh = useCallback(() => {
    setManualRefreshVersion((v) => v + 1);
    refreshSystemStatus();
  }, [refreshSystemStatus]);

  const addMonitorSymbol = useCallback(
    async (sym: string) => {
      const res = await apiClient.addSymbol(sym);
      setSymbols(res.symbols);
      setActiveSymbolState(res.added);
      await refreshSystemStatus();
    },
    [refreshSystemStatus]
  );

  const removeMonitorSymbol = useCallback(
    async (sym: string) => {
      const res = await apiClient.removeSymbol(sym);
      setSymbols(res.symbols);
      setActiveSymbolState((curr) => (res.symbols.includes(curr) ? curr : res.symbols[0]));
      await refreshSystemStatus();
    },
    [refreshSystemStatus]
  );

  const updateSymbolLargeThreshold = useCallback(
    async (sym: string, usd: number) => {
      await apiClient.updateLargeThreshold(sym, usd);
      await refreshSystemStatus();
    },
    [refreshSystemStatus]
  );

  const tickersMap = useMemo(() => {
    const map: Record<string, SymbolTickerInfo> = {};
    for (const item of systemStatus?.tickers || []) {
      map[item.symbol] = item;
    }
    return map;
  }, [systemStatus]);

  const thresholdsMap = useMemo(() => {
    return systemStatus?.large_trade_thresholds || { default: 50000 };
  }, [systemStatus]);

  const ctxVal = useMemo<GlobalSettingsContextValue>(
    () => ({
      symbols,
      activeSymbol,
      setActiveSymbol,
      tickersMap,
      thresholdsMap,
      systemStatus,
      refreshIntervalMs,
      setRefreshIntervalMs,
      manualRefreshVersion,
      triggerManualRefresh,
      alertPrefs,
      updateAlertPrefs,
      addMonitorSymbol,
      removeMonitorSymbol,
      updateSymbolLargeThreshold,
      refreshSystemStatus,
    }),
    [
      symbols,
      activeSymbol,
      setActiveSymbol,
      tickersMap,
      thresholdsMap,
      systemStatus,
      refreshIntervalMs,
      manualRefreshVersion,
      triggerManualRefresh,
      alertPrefs,
      updateAlertPrefs,
      addMonitorSymbol,
      removeMonitorSymbol,
      updateSymbolLargeThreshold,
      refreshSystemStatus,
    ]
  );

  return <GlobalSettingsContext.Provider value={ctxVal}>{children}</GlobalSettingsContext.Provider>;
};

export function useGlobalSettings(): GlobalSettingsContextValue {
  const ctx = useContext(GlobalSettingsContext);
  if (!ctx) {
    throw new Error('useGlobalSettings 必须在 GlobalSettingsProvider 内部调用');
  }
  return ctx;
}
