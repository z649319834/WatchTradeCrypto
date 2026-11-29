/**
 * 路由 Tab 2: 📊 多空筹码分析页 (/analysis)
 * 精简顶栏为一体化分段切换 + 核心价值区点位速览带，联动 K 线/双 CVD 与分价筹码双向分布图。
 */
import React, { useCallback, useEffect, useState } from 'react';
import { KlineSignalChart } from '../../components/analysis/KlineSignalChart/KlineSignalChart';
import { OnchainWhaleCompareCard } from '../../components/analysis/OnchainWhaleCompareCard/OnchainWhaleCompareCard';
import { PricePositionProfile } from '../../components/analysis/PricePositionProfile/PricePositionProfile';
import { useGlobalSettings } from '../../context/GlobalSettingsContext';
import { apiClient } from '../../services/apiClient';
import type { HorizonType, PositionAnalysisResponse } from '../../types/market';
import { formatCryptoPrice } from '../../utils/formatters';
import Styles from './PositionAnalysisPage.module.less';

export const PositionAnalysisPage: React.FC = () => {
  const { activeSymbol, refreshIntervalMs, manualRefreshVersion } = useGlobalSettings();
  const [horizon, setHorizon] = useState<HorizonType>('LONG_TERM');
  const [targetBins, setTargetBins] = useState<number>(48);
  const [data, setData] = useState<PositionAnalysisResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);

  const loadAnalysis = useCallback(async () => {
    try {
      const res = await apiClient.getPositionAnalysis(activeSymbol, horizon, targetBins);
      setData(res);
    } catch {
      // 静默重试
    } finally {
      setLoading(false);
    }
  }, [activeSymbol, horizon, targetBins]);

  useEffect(() => {
    setLoading(true);
    loadAnalysis();
  }, [loadAnalysis, manualRefreshVersion]);

  useEffect(() => {
    if (refreshIntervalMs === 0) return;
    const pollMs = Math.max(3000, refreshIntervalMs);
    const timer = window.setInterval(loadAnalysis, pollMs);
    return () => window.clearInterval(timer);
  }, [loadAnalysis, refreshIntervalMs]);

  const prof = data?.profile;

  return (
    <div className={Styles['analysis-page-root']}>
      {/* 一体化精简控制与关键价位速览条 */}
      <div className={Styles['top-toolbar']}>
        <div className={Styles['segmented-group']}>
          <button
            type="button"
            className={`${Styles['seg-btn']} ${horizon === 'LONG_TERM' ? Styles['seg-active-long'] : ''}`}
            onClick={() => setHorizon('LONG_TERM')}
          >
            📅 长线 · 7天筹码 (1H)
          </button>
          <button
            type="button"
            className={`${Styles['seg-btn']} ${horizon === 'SHORT_TERM' ? Styles['seg-active-short'] : ''}`}
            onClick={() => setHorizon('SHORT_TERM')}
          >
            ⚡ 短线 · 日内活跃 (5m)
          </button>
        </div>

        {prof && (
          <div className={Styles['key-levels-strip']}>
            <span className={Styles['kv-chip']}>
              现价 <strong>${formatCryptoPrice(data?.current_price ?? 0)}</strong>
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
                className={`${Styles['bin-pill']} ${targetBins === n ? Styles['bin-pill-active'] : ''}`}
                onClick={() => setTargetBins(n)}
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
              intervalLabel={horizon === 'LONG_TERM' ? '1H K线' : '5m K线'}
              klines={data.klines}
              cvdSeries={data.dual_cvd.series}
              cvdSummaryText={data.dual_cvd.summary_text}
              pocPrice={data.profile.poc_price}
              vahPrice={data.profile.vah_price}
              valPrice={data.profile.val_price}
              signals={data.signals}
            />

            <PricePositionProfile profile={data.profile} currentPrice={data.current_price} />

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
