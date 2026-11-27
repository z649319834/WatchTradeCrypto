/**
 * 路由 Tab 2: 📊 多空筹码分析页 (/analysis)
 * 支持一键切换【🟢 长线视角 (天级 · 7天全量多空筹码)】与【🟡 短线视角 (分钟级 · 日内活跃筹码)】，
 * 三栏联动展示：K线&双CVD副图 + 高清分价做空(左红)/做多(右绿)双向柱状图 + 四象限归因与链上实名巨鲸印证。
 */
import React, { useCallback, useEffect, useState } from 'react';
import { KlineSignalChart } from '../../components/analysis/KlineSignalChart/KlineSignalChart';
import { OnchainWhaleCompareCard } from '../../components/analysis/OnchainWhaleCompareCard/OnchainWhaleCompareCard';
import { PricePositionProfile } from '../../components/analysis/PricePositionProfile/PricePositionProfile';
import { InfoTooltip } from '../../components/common/InfoTooltip/InfoTooltip';
import { useGlobalSettings } from '../../context/GlobalSettingsContext';
import { apiClient } from '../../services/apiClient';
import type { HorizonType, PositionAnalysisResponse } from '../../types/market';
import Styles from './PositionAnalysisPage.module.less';

export const PositionAnalysisPage: React.FC = () => {
  const { activeSymbol, refreshIntervalMs, manualRefreshVersion } = useGlobalSettings();
  const [horizon, setHorizon] = useState<HorizonType>('LONG_TERM');
  const [targetBins, setTargetBins] = useState<number>(48);
  const [data, setData] = useState<PositionAnalysisResponse | null>(null);

  const loadAnalysis = useCallback(async () => {
    try {
      const res = await apiClient.getPositionAnalysis(activeSymbol, horizon, targetBins);
      setData(res);
    } catch {
      // 静默重试
    }
  }, [activeSymbol, horizon, targetBins]);

  useEffect(() => {
    loadAnalysis();
  }, [loadAnalysis, manualRefreshVersion]);

  useEffect(() => {
    if (refreshIntervalMs === 0) return;
    const pollMs = Math.max(3000, refreshIntervalMs);
    const timer = window.setInterval(loadAnalysis, pollMs);
    return () => window.clearInterval(timer);
  }, [loadAnalysis, refreshIntervalMs]);

  return (
    <div className={Styles['analysis-page-root']}>
      {/* 顶部长短线分析维度控制条 */}
      <div className={Styles['top-toolbar']}>
        <div className={Styles['horizon-switch']}>
          <InfoTooltip termKey="LONG_VS_SHORT_HORIZON" label={<strong>筹码统计周期切换：</strong>} />
          <button
            type="button"
            className={`${Styles['hz-btn']} ${horizon === 'LONG_TERM' ? Styles['hz-btn-long-active'] : ''}`}
            onClick={() => setHorizon('LONG_TERM')}
          >
            🟢 长线视角 (天级 · 7天全量多空合约沉淀)
          </button>
          <button
            type="button"
            className={`${Styles['hz-btn']} ${horizon === 'SHORT_TERM' ? Styles['hz-btn-short-active'] : ''}`}
            onClick={() => setHorizon('SHORT_TERM')}
          >
            🟡 短线视角 (分钟级 · 日内活跃多空争夺)
          </button>
        </div>

        <div className={Styles['bins-control']}>
          <span>价格分档精细度:</span>
          <select
            className={Styles['bin-select']}
            value={targetBins}
            onChange={(e) => setTargetBins(Number(e.target.value))}
          >
            <option value={32}>紧凑阶梯 (32档)</option>
            <option value={48}>标准透视 (48档)</option>
            <option value={68}>精细显微 (68档)</option>
          </select>
        </div>
      </div>

      {/* 三栏主工作区 */}
      {data && (
        <div className={Styles['three-col-layout']}>
          <KlineSignalChart
            symbol={data.symbol}
            intervalLabel={horizon === 'LONG_TERM' ? '1小时K线 (7天跨度)' : '5分钟K线 (日内短波)'}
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
      )}
    </div>
  );
};

export default PositionAnalysisPage;
