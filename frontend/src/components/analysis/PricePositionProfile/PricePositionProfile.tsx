/**
 * 分价位做空（左红）vs 做多（右绿）合约双向分布柱状图面板
 * 支持一键自动定位现价所在价格阶梯，并精简底部档位透视卡片。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
    const scrollContainerRef = useRef<HTMLDivElement | null>(null);
    const descendingLevels = useMemo(
      () => [...profile.levels].sort((a, b) => b.price - a.price),
      [profile.levels]
    );

    const [hoveredLevel, setHoveredLevel] = useState<PriceProfileLevel | null>(null);

    const currentIdx = useMemo(
      () =>
        descendingLevels.findIndex(
          (lv) => currentPrice >= lv.price && currentPrice < lv.price + profile.bin_size
        ),
      [descendingLevels, currentPrice, profile.bin_size]
    );

    const scrollToCurrentPrice = useCallback(() => {
      const box = scrollContainerRef.current;
      if (!box || descendingLevels.length === 0) return;
      const targetIdx =
        currentIdx >= 0
          ? currentIdx
          : Math.max(
            0,
            descendingLevels.findIndex((l) => l.node_type === 'POC')
          );
      const rowApproxHeight = 26;
      const targetTop = Math.max(0, targetIdx * rowApproxHeight - box.clientHeight / 2 + 20);
      box.scrollTo({ top: targetTop, behavior: 'smooth' });
    }, [currentIdx, descendingLevels]);

    // 切换分档粒度或初次加载时自动居中定位现价
    useEffect(() => {
      const timer = window.setTimeout(scrollToCurrentPrice, 80);
      return () => window.clearTimeout(timer);
    }, [profile.bin_size, descendingLevels.length, scrollToCurrentPrice]);

    const activeInspect =
      hoveredLevel ||
      (currentIdx >= 0 ? descendingLevels[currentIdx] : null) ||
      descendingLevels.find((l) => l.node_type === 'POC') ||
      descendingLevels[0];

    return (
      <div className={Styles['position-profile-root']}>
        <div className={Styles['profile-header']}>
          <InfoTooltip termKey="PRICE_POSITION_PROFILE" label={<strong>分价多空筹码分布</strong>} />
          <div className={Styles['header-right']}>
            <span className={Styles['step-tag']}>
              步长 ${formatCryptoPrice(profile.bin_size)}
            </span>
            <button
              type="button"
              className={Styles['center-btn']}
              title="滚动居中定位当前现价档位"
              onClick={scrollToCurrentPrice}
            >
              🎯 现价
            </button>
          </div>
        </div>

        <div className={Styles['axis-caption']}>
          <span className={Styles['cap-short']}>🟢 空单建仓</span>
          <span className={Styles['cap-mid']}>价格档位</span>
          <span className={Styles['cap-long']}>多单建仓 🔴</span>
        </div>

        <div ref={scrollContainerRef} className={Styles['levels-scroll']}>
          {descendingLevels.map((lv, idx) => (
            <ProfileRowItem
              key={lv.price}
              level={lv}
              isCurrentPriceBin={idx === currentIdx}
              onHover={setHoveredLevel}
            />
          ))}
        </div>

        {activeInspect && (
          <div className={Styles['hover-inspector']}>
            <div className={Styles['insp-head']}>
              <span>
                ${formatCryptoPrice(activeInspect.price)}
                {activeInspect.node_type === 'POC'
                  ? ' · 🎯 POC核心'
                  : activeInspect.node_type === 'HVN'
                    ? ' · ⛰️ 密集峰'
                    : ''}
                {activeInspect.wall ? ` · 🛡️真墙 ${formatUsdCompact(activeInspect.wall.visible_usd)}` : ''}
              </span>
              <span
                className={activeInspect.net_usd >= 0 ? Styles['net-long'] : Styles['net-short']}
              >
                净{activeInspect.net_usd >= 0 ? '多' : '空'}{' '}
                {formatUsdCompact(activeInspect.net_usd, true)}
              </span>
            </div>
            <div className={Styles['insp-sub']}>
              <span>
                多 {formatUsdCompact(activeInspect.long_usd)} ({activeInspect.long_pct}%)
              </span>
              <span>
                空 {formatUsdCompact(activeInspect.short_usd)} ({activeInspect.short_pct}%)
              </span>
            </div>
          </div>
        )}
      </div>
    );
  }
);
