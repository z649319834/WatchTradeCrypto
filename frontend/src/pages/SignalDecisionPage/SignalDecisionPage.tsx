/**
 * 路由 Tab 4: 🎯 买卖信号决策页 (/signals)
 * 上半区并列展示当前币种【🟢 长线(天级)】vs【🟡 短线(分钟级)】双作战决策卡，
 * 下半区展示全自选币种 / 当前币种 A/B 分级虚拟滚动信号表与四维 100 分推演拆解。
 */
import React, { useCallback, useEffect, useState } from 'react';
import { HorizonVerdictCard } from '../../components/signals/HorizonVerdictCard/HorizonVerdictCard';
import { SignalFeedTable } from '../../components/signals/SignalFeedTable/SignalFeedTable';
import { useGlobalSettings } from '../../context/GlobalSettingsContext';
import { apiClient } from '../../services/apiClient';
import type { SignalsDashboardResponse } from '../../types/market';
import Styles from './SignalDecisionPage.module.less';

export const SignalDecisionPage: React.FC = () => {
  const { activeSymbol, refreshIntervalMs, manualRefreshVersion } = useGlobalSettings();
  const [scope, setScope] = useState<'ALL' | 'CURRENT'>('ALL');
  const [gradeFilter, setGradeFilter] = useState<string>('ALL');
  const [horizonFilter, setHorizonFilter] = useState<string>('ALL');
  const [data, setData] = useState<SignalsDashboardResponse | null>(null);

  const loadSignals = useCallback(async () => {
    try {
      const res = await apiClient.getSignalsDashboard({
        symbol: activeSymbol,
        scope,
        grade: gradeFilter,
        horizon: horizonFilter,
      });
      setData(res);
    } catch {
      // 静默重试
    }
  }, [activeSymbol, scope, gradeFilter, horizonFilter]);

  useEffect(() => {
    loadSignals();
  }, [loadSignals, manualRefreshVersion]);

  useEffect(() => {
    if (refreshIntervalMs === 0) return;
    const pollMs = Math.max(4000, refreshIntervalMs);
    const timer = window.setInterval(loadSignals, pollMs);
    return () => window.clearInterval(timer);
  }, [loadSignals, refreshIntervalMs]);

  return (
    <div className={Styles['signal-decision-page-root']}>
      {data && (
        <>
          <div className={Styles['dual-verdict-grid']}>
            <HorizonVerdictCard verdict={data.long_term_verdict} />
            <HorizonVerdictCard verdict={data.short_term_verdict} />
          </div>

          <SignalFeedTable
            signals={data.signals}
            activeSymbol={activeSymbol}
            scope={scope}
            onScopeChange={setScope}
            gradeFilter={gradeFilter}
            onGradeFilterChange={setGradeFilter}
            horizonFilter={horizonFilter}
            onHorizonFilterChange={setHorizonFilter}
          />
        </>
      )}
    </div>
  );
};

export default SignalDecisionPage;
