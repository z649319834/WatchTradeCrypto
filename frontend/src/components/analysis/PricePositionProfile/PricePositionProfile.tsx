/**
 * 分价位做空（左红）vs 做多（右绿）合约双向分布柱状图面板
 * 按价格从高到低排布（与左侧 K 线纵轴对齐），内置悬停价格档位深度白话透视器。
 */
import React, { useMemo, useState } from 'react';
import type { PositionProfileData, PriceProfileLevel } from '../../../types/market';
import { formatCryptoPrice, formatUsdCompact } from '../../../utils/formatters';
import { InfoTooltip } from '../../common/InfoTooltip/InfoTooltip';
import { ProfileRowItem } from './ProfileRowItem';
import Styles from './PricePositionProfile.module.less';

interface PricePositionProfileProps {
  profile: PositionProfileData;
  currentPrice: number;
}

export const PricePositionProfile: React.FC<PricePositionProfileProps> = React.memo(
  ({ profile, currentPrice }) => {
    // 倒序排布（高价在上，低价在下，与 K 线价格轴完全一致）
    const descendingLevels = useMemo(
      () => [...profile.levels].sort((a, b) => b.price - a.price),
      [profile.levels]
    );

    const [hoveredLevel, setHoveredLevel] = useState<PriceProfileLevel | null>(null);

    const activeInspect = hoveredLevel || descendingLevels.find((l) => l.node_type === 'POC') || descendingLevels[0];

    return (
      <div className={Styles['position-profile-root']}>
        <div className={Styles['profile-header']}>
          <InfoTooltip termKey="PRICE_POSITION_PROFILE" label={<strong>分价位多空合约底牌</strong>} />
          <span>步长 ${profile.bin_size}</span>
        </div>

        <div className={Styles['axis-caption']}>
          <span className={Styles['cap-short']}>🔴 做空合约量</span>
          <span className={Styles['cap-mid']}>价格阶梯</span>
          <span className={Styles['cap-long']}>做多合约量 🟢</span>
        </div>

        <div className={Styles['levels-scroll']}>
          {descendingLevels.map((lv) => {
            const isCurr =
              currentPrice >= lv.price && currentPrice < lv.price + profile.bin_size;
            return (
              <ProfileRowItem
                key={lv.price}
                level={lv}
                isCurrentPriceBin={isCurr}
                onHover={setHoveredLevel}
              />
            );
          })}
        </div>

        {/* 底部档位悬停白话解读卡 */}
        {activeInspect && (
          <div className={Styles['hover-inspector']}>
            <div className={Styles['insp-head']}>
              <span>
                档位 ${formatCryptoPrice(activeInspect.price)}{' '}
                {activeInspect.node_type === 'POC'
                  ? '· 🎯 POC最密核心'
                  : activeInspect.node_type === 'HVN'
                    ? '· ⛰️ 高量筹码峰'
                    : ''}
              </span>
              <span
                className={
                  activeInspect.net_usd >= 0 ? Styles['net-long'] : Styles['net-short']
                }
              >
                净{activeInspect.net_usd >= 0 ? '多头' : '空头'} {formatUsdCompact(activeInspect.net_usd, true)}
              </span>
            </div>
            <div>
              多单建仓 {formatUsdCompact(activeInspect.long_usd)} ({activeInspect.long_pct}%) vs 空单建仓{' '}
              {formatUsdCompact(activeInspect.short_usd)} ({activeInspect.short_pct}%)
            </div>
            <div>
              {activeInspect.net_usd > 0
                ? '💡 判读：该价位多头主动建仓占优，价格回踩此档易获多头主力成本护盘支撑。'
                : '💡 判读：该价位空头主动压盘占优，价格反弹至此档易遭遇空头套保/压制阻力。'}
              {activeInspect.wall
                ? ` 同时盘口存在 ${formatUsdCompact(activeInspect.wall.visible_usd)} 已验证真挂单墙！`
                : ''}
            </div>
          </div>
        )}
      </div>
    );
  }
);
