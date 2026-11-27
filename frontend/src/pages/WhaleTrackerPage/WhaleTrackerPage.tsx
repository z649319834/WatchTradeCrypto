/**
 * 路由 Tab 3: 🐋 巨鲸动向监控页 (/whales)
 * 追踪链上实名大户与高胜率聪明钱的多空持仓总额对比、开仓均价、强平价以及实时加减仓异动时间轴。
 */
import React, { useCallback, useEffect, useState } from 'react';
import { InfoTooltip } from '../../components/common/InfoTooltip/InfoTooltip';
import { WhaleDeltaTimeline } from '../../components/whales/WhaleDeltaTimeline/WhaleDeltaTimeline';
import { WhalePositionsTable } from '../../components/whales/WhalePositionsTable/WhalePositionsTable';
import { useGlobalSettings } from '../../context/GlobalSettingsContext';
import { apiClient } from '../../services/apiClient';
import type { WhaleTrackerResponse } from '../../types/market';
import { formatUsdCompact } from '../../utils/formatters';
import Styles from './WhaleTrackerPage.module.less';

export const WhaleTrackerPage: React.FC = () => {
  const { activeSymbol, refreshIntervalMs, manualRefreshVersion } = useGlobalSettings();
  const [onlyCurrentSymbol, setOnlyCurrentSymbol] = useState<boolean>(false);
  const [selectedAddress, setSelectedAddress] = useState<string | null>(null);
  const [data, setData] = useState<WhaleTrackerResponse | null>(null);

  const loadWhales = useCallback(async () => {
    try {
      const symParam = onlyCurrentSymbol ? activeSymbol : 'ALL';
      const res = await apiClient.getWhaleTracker(symParam, selectedAddress || undefined);
      setData(res);
    } catch {
      // 保留当前快照
    }
  }, [activeSymbol, onlyCurrentSymbol, selectedAddress]);

  useEffect(() => {
    loadWhales();
  }, [loadWhales, manualRefreshVersion]);

  useEffect(() => {
    if (refreshIntervalMs === 0) return;
    const pollMs = Math.max(4000, refreshIntervalMs);
    const timer = window.setInterval(loadWhales, pollMs);
    return () => window.clearInterval(timer);
  }, [loadWhales, refreshIntervalMs]);

  const sum = data?.summary;

  return (
    <div className={Styles['whale-page-root']}>
      <div className={Styles['summary-row']}>
        <div className={Styles['stat-box']}>
          <div className={Styles['s-label']}>
            <InfoTooltip termKey="ONCHAIN_WHALE_TRACKER" label="实名巨鲸多头 vs 空头总持仓" />
          </div>
          <div className={Styles['s-value']}>
            <span className={Styles['c-long']}>多 {formatUsdCompact(sum?.long_total_usd ?? 0)}</span>
            {' / '}
            <span className={Styles['c-short']}>空 {formatUsdCompact(sum?.short_total_usd ?? 0)}</span>
          </div>
          <div className={Styles['s-sub']}>共追踪 {sum?.active_whale_count ?? 0} 个活跃实名巨鲸席位</div>
        </div>

        <div className={Styles['stat-box']}>
          <div className={Styles['s-label']}>近 24h 巨鲸多空净调仓倾向</div>
          <div
            className={`${Styles['s-value']} ${
              (sum?.net_delta_24h_usd ?? 0) >= 0 ? Styles['c-long'] : Styles['c-short']
            }`}
          >
            {formatUsdCompact(sum?.net_delta_24h_usd ?? 0, true)}
          </div>
          <div className={Styles['s-sub']}>正值代表净加多/平空，负值代表净加空/减多</div>
        </div>

        <div className={Styles['stat-box']}>
          <div className={Styles['s-label']}>高胜率聪明钱 (≥75%) 多头偏向比</div>
          <div className={`${Styles['s-value']} ${Styles['c-whale']}`}>
            {sum?.smart_money_long_pct ?? 50}% 偏多
          </div>
          <div className={Styles['s-sub']}>仅统计历史波段胜率 ≥75% 顶级盈利地址</div>
        </div>

        <div className={Styles['stat-box']}>
          <div className={Styles['s-label']}>24h 触发巨鲸调仓提醒次数</div>
          <div className={Styles['s-value']}>{sum?.delta_events_24h ?? 0} 次异动</div>
          <div className={Styles['s-sub']}>变动超阈值立即弹出右上角全局通知框</div>
        </div>
      </div>

      <div className={Styles['main-split']}>
        <WhalePositionsTable
          positions={data?.positions || []}
          onlyCurrentSymbol={onlyCurrentSymbol}
          activeSymbol={activeSymbol}
          onScopeToggle={setOnlyCurrentSymbol}
          selectedAddress={selectedAddress}
          onSelectAddress={setSelectedAddress}
        />

        <WhaleDeltaTimeline
          deltas={data?.deltas || []}
          selectedAddress={selectedAddress}
          onClearAddress={() => setSelectedAddress(null)}
        />
      </div>
    </div>
  );
};

export default WhaleTrackerPage;
