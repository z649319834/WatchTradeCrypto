/**
 * 分价位多空柱状图独立单行原子组件
 * 动态柱宽严格挂载于组件最外层根节点 CSS 变量 (--short-w / --long-w)，配合 React.memo 隔离重渲染。
 */
import React from 'react';
import type { PriceProfileLevel } from '../../../types/market';
import { formatCryptoPrice, formatUsdCompact } from '../../../utils/formatters';
import Styles from './ProfileRowItem.module.less';

interface ProfileRowItemProps {
  level: PriceProfileLevel;
  isCurrentPriceBin: boolean;
  onHover: (level: PriceProfileLevel) => void;
}

export const ProfileRowItem: React.FC<ProfileRowItemProps> = React.memo(
  ({ level, isCurrentPriceBin, onHover }) => {
    const shortPct = Math.round(level.short_bar_ratio * 100);
    const longPct = Math.round(level.long_bar_ratio * 100);

    const extraCls = [
      level.in_value_area ? Styles['va-row'] : '',
      level.node_type === 'POC' ? Styles['poc-row'] : '',
      isCurrentPriceBin ? Styles['current-price-row'] : '',
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <div
        className={`${Styles['profile-row-root']} ${extraCls}`}
        style={
          {
            '--short-w': `${shortPct}%`,
            '--long-w': `${longPct}%`,
          } as React.CSSProperties
        }
        onMouseEnter={() => onHover(level)}
      >
        <div className={Styles['short-side']}>
          <span className={Styles['amt-text']}>{formatUsdCompact(level.short_usd)}</span>
          <span className={Styles['short-bar']} />
        </div>

        <div className={Styles['price-axis']}>
          {level.wall && <span>{level.wall.status === 'ICEBERG' ? '🧊' : '🛡️'}</span>}
          <span>${formatCryptoPrice(level.price)}</span>
        </div>

        <div className={Styles['long-side']}>
          <span className={Styles['long-bar']} />
          <span className={Styles['amt-text']}>{formatUsdCompact(level.long_usd)}</span>
        </div>
      </div>
    );
  }
);
