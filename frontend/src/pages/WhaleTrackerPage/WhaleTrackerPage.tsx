/**
 * 路由 Tab 3: 🐋 巨鲸动向监控页 (/whales)
 * 精简顶部多空力量对比条 + 持仓榜单与实时调仓流联动。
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
  const totPos = Math.max(1, (sum?.long_total_usd ?? 0) + (sum?.short_total_usd ?? 0));
  const longPct = Math.round(((sum?.long_total_usd ?? totPos * 0.5) / totPos) * 100);

  return (
    <div className={Styles['whale-page-root']}>
      <div className={Styles['summary-row']}>
        <div
          className={Styles['stat-box']}
          style={{ '--long-pct': `${longPct}%` } as React.CSSProperties}
        >
          <div className={Styles['s-head']}>
            <InfoTooltip termKey="ONCHAIN_WHALE_TRACKER" label="实盘巨鲸多空持仓对比" />
            <span className={Styles['seat-tag']}>{sum?.active_whale_count ?? 0} 席在仓</span>
          </div>
          <div className={Styles['pos-bar']}>
            <div className={Styles['pos-bar-long']} />
          </div>
          <div className={Styles['s-foot']}>
            <span className={Styles['c-long']}>
              多 {formatUsdCompact(sum?.long_total_usd ?? 0)} ({longPct}%)
            </span>
            <span className={Styles['c-short']}>
              空 {formatUsdCompact(sum?.short_total_usd ?? 0)} ({100 - longPct}%)
            </span>
          </div>
        </div>

        <div className={Styles['stat-box']}>
          <div className={Styles['s-head']}>
            <span>近 24h 净调仓倾向</span>
          </div>
          <div
            className={`${Styles['s-value']} ${
              (sum?.net_delta_24h_usd ?? 0) >= 0 ? Styles['c-long'] : Styles['c-short']
            }`}
          >
            {formatUsdCompact(sum?.net_delta_24h_usd ?? 0, true)}
          </div>
        </div>

        <div className={Styles['stat-box']}>
          <div className={Styles['s-head']}>
            <span>聪明钱 (胜率≥75%) 偏多度</span>
          </div>
          <div className={`${Styles['s-value']} ${Styles['c-whale']}`}>
            {sum?.smart_money_long_pct ?? 50}% 偏多
          </div>
        </div>

        <div className={Styles['stat-box']}>
          <div className={Styles['s-head']}>
            <span>24h 大额调仓异动</span>
          </div>
          <div className={Styles['s-value']}>{sum?.delta_events_24h ?? 0} 次</div>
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
