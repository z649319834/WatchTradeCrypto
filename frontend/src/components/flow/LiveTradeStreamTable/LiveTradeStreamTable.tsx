/**
 * 多市场（永续合约 + 现货）定高虚拟滚动成交流水表
 * 清晰区分合约四象限动作、现货真金买卖、50ms 聚簇还原巨鲸扫单与强平爆仓单。
 */
import React from 'react';
import { useVirtualList } from '../../../hooks/useVirtualList';
import type { ClusteredTradeItem } from '../../../types/market';
import {
  formatActionLabel,
  formatCryptoPrice,
  formatTimeHms,
  formatUsdCompact,
} from '../../../utils/formatters';
import { InfoTooltip } from '../../common/InfoTooltip/InfoTooltip';
import Styles from './LiveTradeStreamTable.module.less';

interface LiveTradeStreamTableProps {
  trades: ClusteredTradeItem[];
  marketFilter: string;
  onMarketFilterChange: (val: string) => void;
  onlyWhale: boolean;
  onOnlyWhaleChange: (val: boolean) => void;
  onlyLiq: boolean;
  onOnlyLiqChange: (val: boolean) => void;
  minUsd: number;
  onMinUsdChange: (val: number) => void;
}

const ROW_HEIGHT = 38;
const VIEWPORT_HEIGHT = 532;

export const LiveTradeStreamTable: React.FC<LiveTradeStreamTableProps> = React.memo(
  ({
    trades,
    marketFilter,
    onMarketFilterChange,
    onlyWhale,
    onOnlyWhaleChange,
    onlyLiq,
    onOnlyLiqChange,
    minUsd,
    onMinUsdChange,
  }) => {
    const { visibleItems, totalHeight, offsetY, onScroll } = useVirtualList({
      items: trades,
      rowHeight: ROW_HEIGHT,
      viewportHeight: VIEWPORT_HEIGHT,
    });

    return (
      <div
        className={Styles['live-stream-root']}
        style={
          {
            '--virtual-total-h': `${totalHeight}px`,
            '--virtual-offset-y': `${offsetY}px`,
          } as React.CSSProperties
        }
      >
        <div className={Styles['filter-bar']}>
          <div className={Styles['pill-group']}>
            <InfoTooltip termKey="CLUSTER_WHALE_SWEEP" label={<strong>实时成交流水透视</strong>} />
            <button
              type="button"
              className={`${Styles['filter-pill']} ${marketFilter === 'all' ? Styles['filter-pill-active'] : ''}`}
              onClick={() => onMarketFilterChange('all')}
            >
              全部市场
            </button>
            <button
              type="button"
              className={`${Styles['filter-pill']} ${marketFilter === 'futures' ? Styles['filter-pill-active'] : ''}`}
              onClick={() => onMarketFilterChange('futures')}
            >
              永续合约 (Perp)
            </button>
            <button
              type="button"
              className={`${Styles['filter-pill']} ${marketFilter === 'spot' ? Styles['filter-pill-active'] : ''}`}
              onClick={() => onMarketFilterChange('spot')}
            >
              现货 (Spot)
            </button>
            <button
              type="button"
              className={`${Styles['filter-pill']} ${onlyWhale ? Styles['filter-pill-active'] : ''}`}
              onClick={() => onOnlyWhaleChange(!onlyWhale)}
            >
              🐋 仅看大单扫盘
            </button>
            <button
              type="button"
              className={`${Styles['filter-pill']} ${onlyLiq ? Styles['filter-pill-active'] : ''}`}
              onClick={() => onOnlyLiqChange(!onlyLiq)}
            >
              💥 仅看强平爆仓
            </button>
          </div>

          <select
            className={Styles['min-usd-select']}
            value={minUsd}
            onChange={(e) => onMinUsdChange(Number(e.target.value))}
          >
            <option value={0}>金额过滤: 全部</option>
            <option value={10000}>≥ $10K</option>
            <option value={50000}>≥ $50K</option>
            <option value={100000}>≥ $100K</option>
            <option value={250000}>≥ $250K</option>
          </select>
        </div>

        <div className={Styles['table-head']}>
          <span>成交时间</span>
          <span>市场源</span>
          <span>四象限动作归因</span>
          <span>成交均价</span>
          <span>数量</span>
          <span>成交总额</span>
          <span>聚簇还原 &amp; 穿透</span>
        </div>

        <div className={Styles['viewport']} onScroll={onScroll}>
          {trades.length === 0 ? (
            <div className={Styles['empty-box']}>当前筛选条件下暂无匹配的交易流水记录</div>
          ) : (
            <div className={Styles['virtual-spacer']}>
              <div className={Styles['virtual-slice']}>
                {visibleItems.map((item) => {
                  const act = formatActionLabel(item.action_type);
                  const toneCls =
                    act.tone === 'long'
                      ? Styles['tone-long']
                      : act.tone === 'short'
                        ? Styles['tone-short']
                        : Styles['tone-liq'];
                  return (
                    <div
                      key={item.id}
                      className={`${Styles['trade-row']} ${item.is_whale_trade ? Styles['whale-highlight'] : ''}`}
                    >
                      <span>{formatTimeHms(item.timestamp, true)}</span>
                      <span
                        className={`${Styles['mkt-badge']} ${
                          item.market_type === 'futures' ? Styles['mkt-futures'] : Styles['mkt-spot']
                        }`}
                      >
                        {item.market_type === 'futures' ? '合约' : '现货'}
                      </span>
                      <span className={toneCls}>{act.label}</span>
                      <span>${formatCryptoPrice(item.price)}</span>
                      <span>{item.quantity}</span>
                      <span>
                        <strong>{formatUsdCompact(item.quote_volume)}</strong>
                      </span>
                      <span className={Styles['cluster-tag']}>
                        {item.is_whale_trade ? '🐋 大单 · ' : ''}
                        合并 {item.trade_count} 笔
                        {item.slippage_ticks > 0 ? ` · 扫穿 ${item.slippage_ticks} 档` : ''}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }
);
