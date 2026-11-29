/**
 * 后端 REST API 请求客户端封装
 * 统一处理超时、JSON 解析与错误提示信息提取
 */
import type {
  ChartTimeframeOption,
  HorizonType,
  PositionAnalysisResponse,
  PreferredExchangeOption,
  SignalsDashboardResponse,
  SystemStatusResponse,
  TradeFlowPageResponse,
  WhaleTrackerResponse,
} from '../types/market';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
    ...init,
  });
  if (!response.ok) {
    let errMsg = `请求失败 (${response.status})`;
    try {
      const errBody = await response.json();
      if (errBody?.detail) {
        errMsg = String(errBody.detail);
      }
    } catch {
      // 忽略非 JSON 错误体
    }
    throw new Error(errMsg);
  }
  return response.json() as Promise<T>;
}

export const apiClient = {
  /** 获取全局监控币种、现价、连接状态与 7 天存储健康度 */
  getSystemStatus: () => requestJson<SystemStatusResponse>('/api/system/status'),

  /** 动态新增常驻监听币种 */
  addSymbol: (symbol: string) =>
    requestJson<{ symbols: string[]; added: string }>('/api/symbols/add', {
      method: 'POST',
      body: JSON.stringify({ symbol }),
    }),

  /** 移除监控币种 */
  removeSymbol: (symbol: string) =>
    requestJson<{ symbols: string[] }>(`/api/symbols/${encodeURIComponent(symbol)}`, {
      method: 'DELETE',
    }),

  /** 更新大额主动买卖全局弹窗阈值 */
  updateLargeThreshold: (symbol: string, thresholdUsdt: number) =>
    requestJson<{ symbol: string; threshold_usdt: number }>('/api/settings/threshold', {
      method: 'POST',
      body: JSON.stringify({ symbol, threshold_usdt: thresholdUsdt }),
    }),

  /** 切换首选实盘主数据源 (auto / okx / binance / bitget) */
  switchPreferredExchange: (mode: PreferredExchangeOption) =>
    requestJson<{ mode: PreferredExchangeOption; activePrimary: string }>('/api/settings/exchange', {
      method: 'POST',
      body: JSON.stringify({ preferred_exchange: mode }),
    }),

  /** 手动执行 7 天过期数据清理 */
  purgeExpiredStorage: () =>
    requestJson<{ deleted: Record<string, number> }>('/api/storage/purge', { method: 'POST' }),

  /** 手动触发近期历史缺口回填 */
  backfillStorage: () =>
    requestJson<{ mode: string; symbols: string[] }>('/api/storage/backfill', { method: 'POST' }),

  /** 获取 Tab 1: 交易流水监控页数据 */
  getTradeFlowData: (params: {
    symbol: string;
    marketType?: string;
    onlyWhale?: boolean;
    onlyLiquidation?: boolean;
    minUsd?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params.marketType && params.marketType !== 'all') qs.set('market_type', params.marketType);
    if (params.onlyWhale) qs.set('only_whale', 'true');
    if (params.onlyLiquidation) qs.set('only_liquidation', 'true');
    if (params.minUsd && params.minUsd > 0) qs.set('min_usd', String(params.minUsd));
    const queryStr = qs.toString();
    return requestJson<TradeFlowPageResponse>(
      `/api/flow/${encodeURIComponent(params.symbol)}${queryStr ? `?${queryStr}` : ''}`
    );
  },

  /** 获取 Tab 2: 多空筹码分析页数据（支持分时、多周期 K 线及自定义筹码步长） */
  getPositionAnalysis: (
    symbol: string,
    horizon: HorizonType,
    targetBins = 48,
    interval?: ChartTimeframeOption,
    binSize?: number | null
  ) => {
    const qs = new URLSearchParams({
      horizon,
      target_bins: String(targetBins),
    });
    if (interval) {
      qs.set('interval', interval);
    }
    if (binSize && Number.isFinite(binSize) && binSize > 0) {
      qs.set('bin_size', String(binSize));
    }
    return requestJson<PositionAnalysisResponse>(
      `/api/analysis/${encodeURIComponent(symbol)}?${qs.toString()}`
    );
  },

  /** 获取 Tab 3: 巨鲸动向监控页数据 */
  getWhaleTracker: (symbol?: string, address?: string) => {
    const qs = new URLSearchParams();
    if (symbol && symbol !== 'ALL') qs.set('symbol', symbol);
    if (address) qs.set('address', address);
    const queryStr = qs.toString();
    return requestJson<WhaleTrackerResponse>(`/api/whales${queryStr ? `?${queryStr}` : ''}`);
  },

  /** 获取 Tab 4: 长短线买卖信号决策页数据 */
  getSignalsDashboard: (params: {
    symbol: string;
    scope?: 'ALL' | 'CURRENT';
    grade?: string;
    horizon?: string;
    direction?: string;
  }) => {
    const qs = new URLSearchParams({
      symbol: params.symbol,
      scope: params.scope || 'ALL',
    });
    if (params.grade && params.grade !== 'ALL') qs.set('grade', params.grade);
    if (params.horizon && params.horizon !== 'ALL') qs.set('horizon', params.horizon);
    if (params.direction && params.direction !== 'ALL') qs.set('direction', params.direction);
    return requestJson<SignalsDashboardResponse>(`/api/signals/dashboard?${qs.toString()}`);
  },
};
