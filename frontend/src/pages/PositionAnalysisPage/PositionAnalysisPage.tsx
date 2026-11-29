/**
 * 路由 Tab 2: 📊 多空筹码分析页 (/analysis)
 * 支持【分时 / 1分 / 5分 / 15分 / 1小时 / 4小时 / 日线】多周期 K 线切换与长短线分价筹码联动，
 * 默认选中 1 分钟 K 线与步长 200，并通过 localStorage 持久化记忆用户的周期与步长偏好。
 */
import React, { useCallback, useEffect, useState } from 'react';
import { KlineSignalChart } from '../../components/analysis/KlineSignalChart/KlineSignalChart';
import { OnchainWhaleCompareCard } from '../../components/analysis/OnchainWhaleCompareCard/OnchainWhaleCompareCard';
import { PricePositionProfile } from '../../components/analysis/PricePositionProfile/PricePositionProfile';
import { useGlobalSettings } from '../../context/GlobalSettingsContext';
import { apiClient } from '../../services/apiClient';
import type {
  ChartTimeframeOption,
  HorizonType,
  PositionAnalysisResponse,
} from '../../types/market';
import { formatCryptoPrice } from '../../utils/formatters';
import Styles from './PositionAnalysisPage.module.less';

type SavedBinChoice = number | 'AUTO';

interface AnalysisViewPrefs {
  chartMode: ChartTimeframeOption;
  horizon: HorizonType;
  targetBins: number;
  defaultBinChoice: SavedBinChoice;
  binBySymbol: Record<string, SavedBinChoice>;
}

const ANALYSIS_PREFS_STORAGE_KEY = 'wtc_analysis_view_prefs_v1';
const VALID_CHART_MODES: ChartTimeframeOption[] = [
  'time',
  '1m',
  '5m',
  '15m',
  '1h',
  '4h',
  '1d',
];

function loadSavedAnalysisPrefs(): AnalysisViewPrefs {
  const defaults: AnalysisViewPrefs = {
    chartMode: '1m',
    horizon: 'SHORT_TERM',
    targetBins: 48,
    defaultBinChoice: 200,
    binBySymbol: {},
  };
  try {
    const raw = window.localStorage.getItem(ANALYSIS_PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<AnalysisViewPrefs>;
    const validMode = VALID_CHART_MODES.includes(parsed.chartMode as ChartTimeframeOption)
      ? (parsed.chartMode as ChartTimeframeOption)
      : defaults.chartMode;
    const validHorizon =
      parsed.horizon === 'LONG_TERM' || parsed.horizon === 'SHORT_TERM'
        ? parsed.horizon
        : ['time', '1m', '5m', '15m'].includes(validMode)
          ? 'SHORT_TERM'
          : 'LONG_TERM';
    const validBins =
      typeof parsed.targetBins === 'number' && [32, 48, 68].includes(parsed.targetBins)
        ? parsed.targetBins
        : defaults.targetBins;
    const validDefaultBin: SavedBinChoice =
      parsed.defaultBinChoice === 'AUTO' ||
      (typeof parsed.defaultBinChoice === 'number' && parsed.defaultBinChoice > 0)
        ? parsed.defaultBinChoice
        : defaults.defaultBinChoice;
    const cleanMap: Record<string, SavedBinChoice> = {};
    if (parsed.binBySymbol && typeof parsed.binBySymbol === 'object') {
      for (const [k, v] of Object.entries(parsed.binBySymbol)) {
        if (v === 'AUTO' || (typeof v === 'number' && Number.isFinite(v) && v > 0)) {
          cleanMap[k] = v;
        }
      }
    }
    return {
      chartMode: validMode,
      horizon: validHorizon,
      targetBins: validBins,
      defaultBinChoice: validDefaultBin,
      binBySymbol: cleanMap,
    };
  } catch {
    return defaults;
  }
}

export const PositionAnalysisPage: React.FC = () => {
  const { activeSymbol, tickersMap, refreshIntervalMs, manualRefreshVersion } = useGlobalSettings();
  const [viewPrefs, setViewPrefs] = useState<AnalysisViewPrefs>(() => loadSavedAnalysisPrefs());
  const [data, setData] = useState<PositionAnalysisResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);

  const updateViewPrefs = useCallback(
    (updater: (prev: AnalysisViewPrefs) => AnalysisViewPrefs) => {
      setViewPrefs((prev) => {
        const next = updater(prev);
        try {
          window.localStorage.setItem(ANALYSIS_PREFS_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // 忽略本地存储写入异常
        }
        return next;
      });
    },
    []
  );

  const { horizon, chartMode, targetBins } = viewPrefs;
  const symbolBinChoice: SavedBinChoice =
    viewPrefs.binBySymbol[activeSymbol] ?? viewPrefs.defaultBinChoice;
  const currentCustomBin: number | null =
    symbolBinChoice === 'AUTO' ? null : symbolBinChoice;

  const handleCustomBinChange = useCallback(
    (nextBin: number | null) => {
      const choice: SavedBinChoice =
        nextBin !== null && Number.isFinite(nextBin) && nextBin > 0 ? nextBin : 'AUTO';
      updateViewPrefs((prev) => ({
        ...prev,
        defaultBinChoice: choice,
        binBySymbol: {
          ...prev.binBySymbol,
          [activeSymbol]: choice,
        },
      }));
    },
    [activeSymbol, updateViewPrefs]
  );

  const handleHorizonSwitch = useCallback(
    (nextHz: HorizonType) => {
      updateViewPrefs((prev) => {
        let nextMode = prev.chartMode;
        if (nextHz === 'LONG_TERM' && ['time', '1m', '5m', '15m'].includes(prev.chartMode)) {
          nextMode = '1h';
        } else if (nextHz === 'SHORT_TERM' && ['1h', '4h', '1d'].includes(prev.chartMode)) {
          nextMode = '1m';
        }
        return {
          ...prev,
          horizon: nextHz,
          chartMode: nextMode,
        };
      });
    },
    [updateViewPrefs]
  );

  const handleChartModeChange = useCallback(
    (nextMode: ChartTimeframeOption) => {
      const nextHz: HorizonType = ['time', '1m', '5m', '15m'].includes(nextMode)
        ? 'SHORT_TERM'
        : 'LONG_TERM';
      updateViewPrefs((prev) => ({
        ...prev,
        chartMode: nextMode,
        horizon: nextHz,
      }));
    },
    [updateViewPrefs]
  );

  const loadAnalysis = useCallback(async () => {
    try {
      const res = await apiClient.getPositionAnalysis(
        activeSymbol,
        horizon,
        targetBins,
        chartMode,
        currentCustomBin
      );
      setData(res);
    } catch {
      // 静默重试
    } finally {
      setLoading(false);
    }
  }, [activeSymbol, horizon, targetBins, chartMode, currentCustomBin]);

  useEffect(() => {
    setLoading(true);
    loadAnalysis();
  }, [loadAnalysis, manualRefreshVersion]);

  useEffect(() => {
    if (refreshIntervalMs === 0) return;
    const pollMs = Math.max(5000, refreshIntervalMs);
    const timer = window.setInterval(loadAnalysis, pollMs);
    return () => window.clearInterval(timer);
  }, [loadAnalysis, refreshIntervalMs]);

  const prof = data?.profile;
  const liveTickerPx = tickersMap[activeSymbol]?.price;
  const displayPrice =
    data?.symbol === activeSymbol && liveTickerPx && liveTickerPx > 0
      ? liveTickerPx
      : (data?.current_price ?? 0);

  return (
    <div className={Styles['analysis-page-root']}>
      {/* 一体化精简控制与关键价位速览条 */}
      <div className={Styles['top-toolbar']}>
        <div className={Styles['segmented-group']}>
          <button
            type="button"
            className={`${Styles['seg-btn']} ${horizon === 'LONG_TERM' ? Styles['seg-active-long'] : ''}`}
            onClick={() => handleHorizonSwitch('LONG_TERM')}
          >
            📅 波段筹码 (7天)
          </button>
          <button
            type="button"
            className={`${Styles['seg-btn']} ${horizon === 'SHORT_TERM' ? Styles['seg-active-short'] : ''}`}
            onClick={() => handleHorizonSwitch('SHORT_TERM')}
          >
            ⚡ 日内活跃筹码
          </button>
        </div>

        {prof && (
          <div className={Styles['key-levels-strip']}>
            <span className={Styles['kv-chip']}>
              现价 <strong>${formatCryptoPrice(displayPrice)}</strong>
            </span>
            <span className={`${Styles['kv-chip']} ${Styles['c-short']}`}>
              VAH 阻力 ${formatCryptoPrice(prof.vah_price)}
            </span>
            <span className={`${Styles['kv-chip']} ${Styles['c-accent']}`}>
              POC 核心 ${formatCryptoPrice(prof.poc_price)}
            </span>
            <span className={`${Styles['kv-chip']} ${Styles['c-long']}`}>
              VAL 支撑 ${formatCryptoPrice(prof.val_price)}
            </span>
          </div>
        )}

        <div className={Styles['bins-control']}>
          <span>分箱粒度</span>
          <div className={Styles['bin-pills']}>
            {[32, 48, 68].map((n) => (
              <button
                key={n}
                type="button"
                className={`${Styles['bin-pill']} ${
                  currentCustomBin === null && targetBins === n ? Styles['bin-pill-active'] : ''
                }`}
                onClick={() => {
                  updateViewPrefs((prev) => ({
                    ...prev,
                    targetBins: n,
                    defaultBinChoice: 'AUTO',
                    binBySymbol: {
                      ...prev.binBySymbol,
                      [activeSymbol]: 'AUTO',
                    },
                  }));
                }}
              >
                {n}档
              </button>
            ))}
          </div>
        </div>
      </div>

      {!data && loading ? (
        <div className={Styles['loading-box']}>正在同步 {activeSymbol} 实盘 K 线与分价筹码数据...</div>
      ) : (
        data && (
          <div className={Styles['three-col-layout']}>
            <KlineSignalChart
              symbol={data.symbol}
              chartMode={chartMode}
              onChartModeChange={handleChartModeChange}
              klines={data.klines}
              livePrice={displayPrice}
              cvdSeries={data.dual_cvd.series}
              cvdSummaryText={data.dual_cvd.summary_text}
              pocPrice={data.profile.poc_price}
              vahPrice={data.profile.vah_price}
              valPrice={data.profile.val_price}
              signals={data.signals}
            />

            <PricePositionProfile
              profile={data.profile}
              currentPrice={displayPrice}
              customBinSize={currentCustomBin}
              onCustomBinSizeChange={handleCustomBinChange}
            />

            <OnchainWhaleCompareCard
              quadrant={data.profile.quadrant_summary}
              dominantLongZone={data.profile.dominant_long_zone}
              dominantShortZone={data.profile.dominant_short_zone}
              whaleCompare={data.whale_compare}
            />
          </div>
        )
      )}
    </div>
  );
};

export default PositionAnalysisPage;
