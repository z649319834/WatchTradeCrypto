/**
 * 多市场（永续合约 + 现货）定高虚拟滚动成交流水表
 * 新增：一键暂停/恢复实时滚屏、分段式市场切换器与筛选一键重置。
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
  paused?: boolean;
  onPausedToggle?: () => void;
}

const ROW_HEIGHT = 36;
const VIEWPORT_HEIGHT = 536;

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
    paused = false,
    onPausedToggle,
  }) => {
    const { visibleItems, totalHeight, offsetY, onScroll } = useVirtualList({
      items: trades,
      rowHeight: ROW_HEIGHT,
      viewportHeight: VIEWPORT_HEIGHT,
    });

    const hasActiveFilter = marketFilter !== 'all' || onlyWhale || onlyLiq || minUsd > 0;

    const resetFilters = () => {
      onMarketFilterChange('all');
      onOnlyWhaleChange(false);
      onOnlyLiqChange(false);
      onMinUsdChange(0);
    };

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
          <div className={Styles['left-filters']}>
            <div className={Styles['seg-box']}>
              {[
                { key: 'all', label: '全部' },
                { key: 'futures', label: '合约' },
                { key: 'spot', label: '现货' },
              ].map((m) => (
                <button
                  key={m.key}
                  type="button"
                  className={`${Styles['seg-item']} ${marketFilter === m.key ? Styles['seg-item-active'] : ''}`}
                  onClick={() => onMarketFilterChange(m.key)}
                >
                  {m.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              className={`${Styles['filter-pill']} ${onlyWhale ? Styles['filter-pill-active'] : ''}`}
              onClick={() => onOnlyWhaleChange(!onlyWhale)}
            >
              🐋 大单
            </button>
            <button
              type="button"
              className={`${Styles['filter-pill']} ${onlyLiq ? Styles['filter-pill-active'] : ''}`}
              onClick={() => onOnlyLiqChange(!onlyLiq)}
            >
              💥 爆仓
            </button>

            <select
              className={Styles['min-usd-select']}
              value={minUsd}
              onChange={(e) => onMinUsdChange(Number(e.target.value))}
            >
              <option value={0}>金额: 不限</option>
              <option value={10000}>≥ $10K</option>
              <option value={50000}>≥ $50K</option>
              <option value={100000}>≥ $100K</option>
              <option value={250000}>≥ $250K</option>
            </select>

            {hasActiveFilter && (
              <button type="button" className={Styles['reset-btn']} onClick={resetFilters}>
                重置
              </button>
            )}
          </div>

          <div className={Styles['right-controls']}>
            {onPausedToggle && (
              <button
                type="button"
                className={`${Styles['pause-btn']} ${paused ? Styles['pause-btn-active'] : ''}`}
                onClick={onPausedToggle}
              >
                {paused ? '▶ 继续实时流' : '⏸ 暂停滚屏'}
              </button>
            )}
          </div>
        </div>

        <div className={Styles['table-head']}>
          <span>时间 (UTC+8)</span>
          <span>市场</span>
          <span>四象限归因</span>
          <span>成交价</span>
          <span>数量</span>
          <span>金额</span>
          <span>聚簇 &amp; 滑点</span>
        </div>

        <div className={Styles['viewport']} onScroll={onScroll}>
          {trades.length === 0 ? (
            <div className={Styles['empty-box']}>暂无符合当前筛选条件的成交记录</div>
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
                      <span className={Styles['time-col']}>{formatTimeHms(item.timestamp, true)}</span>
                      <span
                        className={`${Styles['mkt-badge']} ${
                          item.market_type === 'futures' ? Styles['mkt-futures'] : Styles['mkt-spot']
                        }`}
                      >
                        {item.market_type === 'futures' ? '合约' : '现货'}
                      </span>
                      <span className={toneCls}>{act.label}</span>
                      <span>${formatCryptoPrice(item.price)}</span>
                      <span className={Styles['muted-col']}>{item.quantity}</span>
                      <strong>{formatUsdCompact(item.quote_volume)}</strong>
                      <span className={Styles['cluster-tag']}>
                        {item.is_whale_trade ? '🐋 大单 · ' : ''}
                        {item.trade_count}笔
                        {item.slippage_ticks > 0 ? ` · 穿${item.slippage_ticks}档` : ''}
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
