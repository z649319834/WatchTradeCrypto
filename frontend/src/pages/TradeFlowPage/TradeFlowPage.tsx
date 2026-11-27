/**
 * 路由 Tab 1: 🌊 交易流水监控页 (/trade-flow)
 * 实时展示现货与永续合约成交流水、50ms 聚簇巨鲸扫盘单、强平爆仓单，
 * 以及现价 ±3% 盘口防欺诈真假墙与机构 TWAP / 庄家对倒刷量指纹。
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
      setStreamList(res.trades);
    } catch {
      // 保留旧视图数据防抖
    }
  }, [activeSymbol, marketFilter, onlyWhale, onlyLiq, minUsd]);

  useEffect(() => {
    fetchFlowData();
  }, [fetchFlowData, manualRefreshVersion]);

  // 按用户顶栏设定的刷新间隔定时更新盘口墙与统计汇总
  useEffect(() => {
    if (refreshIntervalMs === 0) return;
    const pollMs = Math.max(3000, refreshIntervalMs);
    const timer = window.setInterval(fetchFlowData, pollMs);
    return () => window.clearInterval(timer);
  }, [fetchFlowData, refreshIntervalMs]);

  // 订阅 WebSocket 节流后的实时成交批次，秒级推入列表顶部
  useEffect(() => {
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
  }, [activeSymbol, marketFilter, onlyWhale, onlyLiq, minUsd, subscribeTradeTicks]);

  const sum = pageData?.summary;

  return (
    <div className={Styles['trade-flow-page-root']}>
      {/* 顶部多空流水核心统计带 */}
      <div className={Styles['summary-strip']}>
        <div className={Styles['stat-card']}>
          <div className={Styles['stat-title']}>
            <InfoTooltip termKey="FOUR_QUADRANT_OI" label={`${activeSymbol} 近 1 小时净主动资金 (CVD)`} />
          </div>
          <div
            className={`${Styles['stat-main']} ${
              (sum?.net_cvd_1h_usd ?? 0) >= 0 ? Styles['val-long'] : Styles['val-short']
            }`}
          >
            {sum ? formatUsdCompact(sum.net_cvd_1h_usd, true) : '--'}
          </div>
          <div className={Styles['stat-sub']}>
            主动买 {formatUsdCompact(sum?.buy_1h_usd ?? 0)} / 主动卖 {formatUsdCompact(sum?.sell_1h_usd ?? 0)}
          </div>
        </div>

        <div className={Styles['stat-card']}>
          <div className={Styles['stat-title']}>
            <InfoTooltip termKey="DUAL_CVD_DIVERGENCE" label="近 24 小时合约主动净差额" />
          </div>
          <div
            className={`${Styles['stat-main']} ${
              (sum?.net_cvd_24h_usd ?? 0) >= 0 ? Styles['val-long'] : Styles['val-short']
            }`}
          >
            {sum ? formatUsdCompact(sum.net_cvd_24h_usd, true) : '--'}
          </div>
          <div className={Styles['stat-sub']}>
            主动买 {formatUsdCompact(sum?.buy_24h_usd ?? 0)} / 主动卖 {formatUsdCompact(sum?.sell_24h_usd ?? 0)}
          </div>
        </div>

        <div className={Styles['stat-card']}>
          <div className={Styles['stat-title']}>
            <InfoTooltip termKey="CLUSTER_WHALE_SWEEP" label="24h 聚簇巨鲸扫盘笔数" />
          </div>
          <div className={Styles['stat-main']}>{sum?.whale_count_24h ?? 0} 笔大单</div>
          <div className={Styles['stat-sub']}>经 50ms 切片还原真实机构吃单手笔</div>
        </div>

        <div className={Styles['stat-card']}>
          <div className={Styles['stat-title']}>
            <InfoTooltip termKey="CLUSTER_WHALE_SWEEP" label="24h 多空强平爆仓燃料对比" />
          </div>
          <div className={Styles['stat-main']}>
            <span className={Styles['val-short']}>多爆 {formatUsdCompact(sum?.long_liq_24h_usd ?? 0)}</span>
            {' / '}
            <span className={Styles['val-long']}>空爆 {formatUsdCompact(sum?.short_liq_24h_usd ?? 0)}</span>
          </div>
          <div className={Styles['stat-sub']}>极值爆仓后止跌常伴随高胜率反转</div>
        </div>
      </div>

      {/* 主体左右双栏：左侧虚拟滚动流水大表 + 右侧防欺诈真假墙与算法指纹台 */}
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
