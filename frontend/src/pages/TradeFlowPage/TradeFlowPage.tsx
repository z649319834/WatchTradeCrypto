/**
 * 路由 Tab 1: 🌊 交易流水监控页 (/trade-flow)
 * 顶部可视化买卖力量比例条 + 左侧支持一键暂停滚屏的实时成交流水表 + 右侧防欺诈真假墙雷达。
 */
import React, { useCallback, useEffect, useState } from 'react';
import { InfoTooltip } from '../../components/common/InfoTooltip/InfoTooltip';
import { LiveTradeStreamTable } from '../../components/flow/LiveTradeStreamTable/LiveTradeStreamTable';
import { OrderbookSpoofRadar } from '../../components/flow/OrderbookSpoofRadar/OrderbookSpoofRadar';
import { useGlobalAlerts } from '../../context/GlobalAlertContext';
import { useGlobalSettings } from '../../context/GlobalSettingsContext';
import { apiClient } from '../../services/apiClient';
import type { ClusteredTradeItem, TradeFlowPageResponse } from '../../types/market';
import { formatUsdCompact } from '../../utils/formatters';
import Styles from './TradeFlowPage.module.less';

export const TradeFlowPage: React.FC = () => {
  const { activeSymbol, refreshIntervalMs, manualRefreshVersion } = useGlobalSettings();
  const { subscribeTradeTicks } = useGlobalAlerts();

  const [marketFilter, setMarketFilter] = useState<string>('all');
  const [onlyWhale, setOnlyWhale] = useState<boolean>(false);
  const [onlyLiq, setOnlyLiq] = useState<boolean>(false);
  const [minUsd, setMinUsd] = useState<number>(0);
  const [streamPaused, setStreamPaused] = useState<boolean>(false);

  const [pageData, setPageData] = useState<TradeFlowPageResponse | null>(null);
  const [streamList, setStreamList] = useState<ClusteredTradeItem[]>([]);

  const fetchFlowData = useCallback(async () => {
    try {
      const res = await apiClient.getTradeFlowData({
        symbol: activeSymbol,
        marketType: marketFilter,
        onlyWhale,
        onlyLiquidation: onlyLiq,
        minUsd,
      });
      setPageData(res);
      if (!streamPaused) {
        setStreamList(res.trades);
      }
    } catch {
      // 保留旧视图数据防抖
    }
  }, [activeSymbol, marketFilter, onlyWhale, onlyLiq, minUsd, streamPaused]);

  useEffect(() => {
    fetchFlowData();
  }, [fetchFlowData, manualRefreshVersion]);

  useEffect(() => {
    if (refreshIntervalMs === 0) return;
    const pollMs = Math.max(3000, refreshIntervalMs);
    const timer = window.setInterval(fetchFlowData, pollMs);
    return () => window.clearInterval(timer);
  }, [fetchFlowData, refreshIntervalMs]);

  useEffect(() => {
    if (streamPaused) return;
    return subscribeTradeTicks((batch) => {
      const matched = batch.filter(
        (t) =>
          t.symbol === activeSymbol &&
          (marketFilter === 'all' || t.market_type === marketFilter) &&
          (!onlyWhale || t.is_whale_trade) &&
          (!onlyLiq || t.is_liquidation) &&
          t.quote_volume >= minUsd
      );
      if (matched.length > 0) {
        setStreamList((prev) => {
          const seen = new Set(prev.map((p) => p.id));
          const fresh = matched.filter((m) => !seen.has(m.id));
          return [...fresh, ...prev].slice(0, 350);
        });
      }
    });
  }, [activeSymbol, marketFilter, onlyWhale, onlyLiq, minUsd, streamPaused, subscribeTradeTicks]);

  const sum = pageData?.summary;
  const tot1h = Math.max(1, (sum?.buy_1h_usd ?? 0) + (sum?.sell_1h_usd ?? 0));
  const buy1hPct = Math.round(((sum?.buy_1h_usd ?? tot1h * 0.5) / tot1h) * 100);

  const tot24h = Math.max(1, (sum?.buy_24h_usd ?? 0) + (sum?.sell_24h_usd ?? 0));
  const buy24hPct = Math.round(((sum?.buy_24h_usd ?? tot24h * 0.5) / tot24h) * 100);

  return (
    <div className={Styles['trade-flow-page-root']}>
      <div className={Styles['summary-strip']}>
        <div
          className={Styles['stat-card']}
          style={{ '--buy-pct': `${buy1hPct}%` } as React.CSSProperties}
        >
          <div className={Styles['stat-head']}>
            <InfoTooltip termKey="FOUR_QUADRANT_OI" label="近 1h 主动净资金 (CVD)" />
            <span
              className={`${Styles['stat-val']} ${
                (sum?.net_cvd_1h_usd ?? 0) >= 0 ? Styles['val-long'] : Styles['val-short']
              }`}
            >
              {sum ? formatUsdCompact(sum.net_cvd_1h_usd, true) : '--'}
            </span>
          </div>
          <div className={Styles['ratio-bar']}>
            <div className={Styles['ratio-buy']} />
          </div>
          <div className={Styles['stat-foot']}>
            <span>买 {formatUsdCompact(sum?.buy_1h_usd ?? 0)} ({buy1hPct}%)</span>
            <span>卖 {formatUsdCompact(sum?.sell_1h_usd ?? 0)} ({100 - buy1hPct}%)</span>
          </div>
        </div>

        <div
          className={Styles['stat-card']}
          style={{ '--buy-pct': `${buy24hPct}%` } as React.CSSProperties}
        >
          <div className={Styles['stat-head']}>
            <InfoTooltip termKey="DUAL_CVD_DIVERGENCE" label="24h 合约净主动差额" />
            <span
              className={`${Styles['stat-val']} ${
                (sum?.net_cvd_24h_usd ?? 0) >= 0 ? Styles['val-long'] : Styles['val-short']
              }`}
            >
              {sum ? formatUsdCompact(sum.net_cvd_24h_usd, true) : '--'}
            </span>
          </div>
          <div className={Styles['ratio-bar']}>
            <div className={Styles['ratio-buy']} />
          </div>
          <div className={Styles['stat-foot']}>
            <span>买 {formatUsdCompact(sum?.buy_24h_usd ?? 0)} ({buy24hPct}%)</span>
            <span>卖 {formatUsdCompact(sum?.sell_24h_usd ?? 0)} ({100 - buy24hPct}%)</span>
          </div>
        </div>

        <div className={Styles['stat-card']}>
          <div className={Styles['stat-head']}>
            <InfoTooltip termKey="CLUSTER_WHALE_SWEEP" label="24h 聚簇机构大单" />
            <span className={Styles['stat-val']}>{sum?.whale_count_24h ?? 0} 笔</span>
          </div>
          <div className={Styles['stat-foot-single']}>50ms 同向碎单聚合还原真实扫盘</div>
        </div>

        <div className={Styles['stat-card']}>
          <div className={Styles['stat-head']}>
            <InfoTooltip termKey="CLUSTER_WHALE_SWEEP" label="24h 强平爆仓对比" />
          </div>
          <div className={Styles['liq-pair']}>
            <span className={Styles['val-short']}>
              多爆 {formatUsdCompact(sum?.long_liq_24h_usd ?? 0)}
            </span>
            <span className={Styles['sep']}>/</span>
            <span className={Styles['val-long']}>
              空爆 {formatUsdCompact(sum?.short_liq_24h_usd ?? 0)}
            </span>
          </div>
        </div>
      </div>

      <div className={Styles['main-grid']}>
        <LiveTradeStreamTable
          trades={streamList}
          marketFilter={marketFilter}
          onMarketFilterChange={setMarketFilter}
          onlyWhale={onlyWhale}
          onOnlyWhaleChange={setOnlyWhale}
          onlyLiq={onlyLiq}
          onOnlyLiqChange={setOnlyLiq}
          minUsd={minUsd}
          onMinUsdChange={setMinUsd}
          paused={streamPaused}
          onPausedToggle={() => setStreamPaused((p) => !p)}
        />

        {pageData && (
          <OrderbookSpoofRadar
            microstructure={pageData.microstructure}
            algoFootprint={pageData.algo_footprint}
          />
        )}
      </div>
    </div>
  );
};

export default TradeFlowPage;
