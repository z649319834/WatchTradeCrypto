/**
 * 四象限合约开平仓归因占比 & Hyperliquid 链上实名巨鲸成本交叉印证卡
 */
import React from 'react';
import { useNavigate } from 'react-router-dom';
import type { PositionProfileData } from '../../../types/market';
import { formatCryptoPrice, formatUsdCompact } from '../../../utils/formatters';
import { InfoTooltip } from '../../common/InfoTooltip/InfoTooltip';
import Styles from './OnchainWhaleCompareCard.module.less';

interface OnchainWhaleCompareCardProps {
  quadrant: PositionProfileData['quadrant_summary'];
  dominantLongZone: number;
  dominantShortZone: number;
  whaleCompare: {
    long_total_usd: number;
    short_total_usd: number;
    avg_long_entry: number;
    avg_short_entry: number;
    whale_count: number;
  };
}

export const OnchainWhaleCompareCard: React.FC<OnchainWhaleCompareCardProps> = React.memo(
  ({ quadrant, dominantLongZone, dominantShortZone, whaleCompare }) => {
    const navigate = useNavigate();
    const wTot = Math.max(1, whaleCompare.long_total_usd + whaleCompare.short_total_usd);
    const wLongPct = Math.round((whaleCompare.long_total_usd / wTot) * 100);

    return (
      <div
        className={Styles['whale-compare-root']}
        style={{ '--whale-long-pct': `${wLongPct}%` } as React.CSSProperties}
      >
        {/* 卡片 1：四象限归因 */}
        <div className={Styles['side-card']}>
          <div className={Styles['card-head']}>
            <InfoTooltip termKey="FOUR_QUADRANT_OI" label="成交 × ΔOI 四象限归因" />
          </div>
          <div className={Styles['quad-grid']}>
            <div className={Styles['quad-cell']}>
              <div className={Styles['q-title']}>🔴 真多头开仓</div>
              <div className={`${Styles['q-val']} ${Styles['c-long']}`}>
                {quadrant.long_open_pct}% ({formatUsdCompact(quadrant.long_open_usd)})
              </div>
            </div>
            <div className={Styles['quad-cell']}>
              <div className={Styles['q-title']}>🟢 真空头开仓</div>
              <div className={`${Styles['q-val']} ${Styles['c-short']}`}>
                {quadrant.short_open_pct}% ({formatUsdCompact(quadrant.short_open_usd)})
              </div>
            </div>
            <div className={Styles['quad-cell']}>
              <div className={Styles['q-title']}>⚠️ 空头回补平仓</div>
              <div className={`${Styles['q-val']} ${Styles['c-muted']}`}>
                {quadrant.short_close_pct}%
              </div>
            </div>
            <div className={Styles['quad-cell']}>
              <div className={Styles['q-title']}>⚠️ 多头止损平仓</div>
              <div className={`${Styles['q-val']} ${Styles['c-muted']}`}>
                {quadrant.long_close_pct}%
              </div>
            </div>
          </div>

          <div className={Styles['kv-row']}>
            <span>下方最强多头沉淀位</span>
            <strong className={Styles['c-long']}>${formatCryptoPrice(dominantLongZone)}</strong>
          </div>
          <div className={Styles['kv-row']}>
            <span>上方最强空头压制位</span>
            <strong className={Styles['c-short']}>${formatCryptoPrice(dominantShortZone)}</strong>
          </div>
        </div>

        {/* 卡片 2：Hyperliquid 链上实名巨鲸印证 */}
        <div className={Styles['side-card']}>
          <div className={Styles['card-head']}>
            <InfoTooltip termKey="ONCHAIN_WHALE_TRACKER" label="链上实名巨鲸底牌印证" />
            <span>{whaleCompare.whale_count} 席</span>
          </div>

          <div className={Styles['kv-row']}>
            <span className={Styles['c-long']}>
              做多 {formatUsdCompact(whaleCompare.long_total_usd)} ({wLongPct}%)
            </span>
            <span className={Styles['c-short']}>
              做空 {formatUsdCompact(whaleCompare.short_total_usd)} ({100 - wLongPct}%)
            </span>
          </div>

          <div className={Styles['ratio-track']}>
            <div className={Styles['ratio-long-fill']} />
          </div>

          <div className={Styles['kv-row']}>
            <span>巨鲸多单平均建仓价</span>
            <strong className={Styles['c-long']}>
              ${formatCryptoPrice(whaleCompare.avg_long_entry)}
            </strong>
          </div>
          <div className={Styles['kv-row']}>
            <span>巨鲸空单平均建仓价</span>
            <strong className={Styles['c-short']}>
              ${formatCryptoPrice(whaleCompare.avg_short_entry)}
            </strong>
          </div>

          <button
            type="button"
            className={Styles['jump-btn']}
            onClick={() => navigate('/whales')}
          >
            🐋 查看实名巨鲸地址与调仓明细 →
          </button>
        </div>
      </div>
    );
  }
);
