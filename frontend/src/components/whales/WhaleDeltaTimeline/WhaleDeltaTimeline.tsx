/**
 * 实名巨鲸调仓异动实时时间轴 (WhaleDeltaTimeline)
 * 记录每一次新建仓、加仓、减仓与多空反手的前后仓位对比与成交时市价。
 */
import React from 'react';
import type { WhaleDeltaItem } from '../../../types/market';
import {
  formatCryptoPrice,
  formatDateShort,
  formatUsdCompact,
  formatWhaleAction,
  shortenAddress,
} from '../../../utils/formatters';
import Styles from './WhaleDeltaTimeline.module.less';

interface WhaleDeltaTimelineProps {
  deltas: WhaleDeltaItem[];
  selectedAddress: string | null;
  onClearAddress: () => void;
}

export const WhaleDeltaTimeline: React.FC<WhaleDeltaTimelineProps> = React.memo(
  ({ deltas, selectedAddress, onClearAddress }) => {
    return (
      <div className={Styles['whale-timeline-root']}>
        <div className={Styles['timeline-head']}>
          <span>⚡ 巨鲸实时加减仓异动流 ({deltas.length})</span>
          {selectedAddress && (
            <button type="button" className={Styles['clear-btn']} onClick={onClearAddress}>
              已筛选 {shortenAddress(selectedAddress)} ✕
            </button>
          )}
        </div>

        <div className={Styles['event-list']}>
          {deltas.length === 0 ? (
            <div className={Styles['empty-tip']}>
              持续监听实名巨鲸仓位快照中，一旦发生 ≥$100K 加减仓将立即在此记录并弹出右上角全局提醒框！
            </div>
          ) : (
            deltas.map((d) => {
              const isLong = d.side === 'LONG';
              return (
                <div key={d.id} className={Styles['delta-card']}>
                  <div className={Styles['row-top']}>
                    <span>
                      {d.symbol} · {formatWhaleAction(d.action)}{' '}
                      <span className={isLong ? Styles['c-long'] : Styles['c-short']}>
                        ({isLong ? '多单' : '空单'})
                      </span>
                    </span>
                    <span className={Styles['time-str']}>{formatDateShort(d.timestamp)}</span>
                  </div>
                  <div>
                    {d.label} ({shortenAddress(d.address)})
                  </div>
                  <div className={Styles['pos-change']}>
                    仓位 {formatUsdCompact(d.prev_usd)} → <strong>{formatUsdCompact(d.curr_usd)}</strong> (
                    <span className={d.delta_usd >= 0 ? Styles['c-long'] : Styles['c-short']}>
                      {formatUsdCompact(d.delta_usd, true)}
                    </span>
                    )
                  </div>
                  <div className={Styles['time-str']}>
                    建仓均价 ${formatCryptoPrice(d.entry_price)} · 变动时市价 ${formatCryptoPrice(d.mark_price)}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    );
  }
);
