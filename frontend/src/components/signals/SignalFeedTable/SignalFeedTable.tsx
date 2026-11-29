/**
 * 实时与历史 A/B 级买卖信号虚拟滚动列表 + 点击展开四维 100 分推演拆解器
 */
import React, { useState } from 'react';
import { useVirtualList } from '../../../hooks/useVirtualList';
import type { TradingSignalItem } from '../../../types/market';
import { formatCryptoPrice, formatDateShort } from '../../../utils/formatters';
import { InfoTooltip } from '../../common/InfoTooltip/InfoTooltip';
import Styles from './SignalFeedTable.module.less';

interface SignalFeedTableProps {
  signals: TradingSignalItem[];
  activeSymbol: string;
  scope: 'ALL' | 'CURRENT';
  onScopeChange: (s: 'ALL' | 'CURRENT') => void;
  gradeFilter: string;
  onGradeFilterChange: (g: string) => void;
  horizonFilter: string;
  onHorizonFilterChange: (h: string) => void;
}

const ROW_HEIGHT = 44;
const VIEWPORT_HEIGHT = 360;

function getOutcomeBadge(sig: TradingSignalItem): { text: string; cls: string } {
  const pnl = sig.outcome_pnl_pct;
  const pnlStr = pnl !== undefined ? ` ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}%` : '';
  switch (sig.outcome_status) {
    case 'HIT_TP2':
      return { text: `🎯 达TP2${pnlStr}`, cls: Styles['outcome-win'] };
    case 'HIT_TP1':
      return { text: `✅ 达TP1${pnlStr}`, cls: Styles['outcome-win'] };
    case 'STOPPED_OUT':
      return { text: `❌ 止损${pnlStr}`, cls: Styles['outcome-loss'] };
    case 'IN_PROFIT':
      if ((pnl ?? 0) >= 0) {
        return { text: `🔴 浮盈${pnlStr}`, cls: Styles['outcome-win'] };
      }
      return { text: `🟢 浮亏${pnlStr}`, cls: Styles['outcome-loss'] };
    case 'PENDING_ENTRY':
    default:
      return { text: '⏳ 待进场', cls: Styles['outcome-pending'] };
  }
}

export const SignalFeedTable: React.FC<SignalFeedTableProps> = React.memo(
  ({
    signals,
    activeSymbol,
    scope,
    onScopeChange,
    gradeFilter,
    onGradeFilterChange,
    horizonFilter,
    onHorizonFilterChange,
  }) => {
    const [selectedSig, setSelectedSig] = useState<TradingSignalItem | null>(null);

    const { visibleItems, totalHeight, offsetY, onScroll } = useVirtualList({
      items: signals,
      rowHeight: ROW_HEIGHT,
      viewportHeight: VIEWPORT_HEIGHT,
    });

    return (
      <div
        className={Styles['signal-table-root']}
        style={
          {
            '--sig-total-h': `${totalHeight}px`,
            '--sig-offset-y': `${offsetY}px`,
          } as React.CSSProperties
        }
      >
        <div className={Styles['toolbar']}>
          <div className={Styles['filter-group']}>
            <InfoTooltip
              termKey="FOUR_DIM_RESONANCE"
              label={<strong>7天滚动买卖信号记录 (点击任意行展开四维推演)</strong>}
            />
            <button
              type="button"
              className={`${Styles['f-btn']} ${scope === 'ALL' ? Styles['f-btn-active'] : ''}`}
              onClick={() => onScopeChange('ALL')}
            >
              全自选币种汇总
            </button>
            <button
              type="button"
              className={`${Styles['f-btn']} ${Styles['f-btn-sym']} ${scope === 'CURRENT' ? Styles['f-btn-active'] : ''}`}
              onClick={() => onScopeChange('CURRENT')}
            >
              仅看 {activeSymbol}
            </button>
          </div>

          <div className={Styles['filter-group']}>
            <button
              type="button"
              className={`${Styles['f-btn']} ${gradeFilter === 'ALL' ? Styles['f-btn-active'] : ''}`}
              onClick={() => onGradeFilterChange('ALL')}
            >
              全部等级
            </button>
            <button
              type="button"
              className={`${Styles['f-btn']} ${gradeFilter === 'A' ? Styles['f-btn-active'] : ''}`}
              onClick={() => onGradeFilterChange('A')}
            >
              ⭐ 仅看A级强共振
            </button>
            <button
              type="button"
              className={`${Styles['f-btn']} ${horizonFilter === 'ALL' ? Styles['f-btn-active'] : ''}`}
              onClick={() => onHorizonFilterChange('ALL')}
            >
              长+短线
            </button>
            <button
              type="button"
              className={`${Styles['f-btn']} ${horizonFilter === 'LONG_TERM' ? Styles['f-btn-active'] : ''}`}
              onClick={() => onHorizonFilterChange('LONG_TERM')}
            >
              📅 仅长线(天)
            </button>
            <button
              type="button"
              className={`${Styles['f-btn']} ${horizonFilter === 'SHORT_TERM' ? Styles['f-btn-active'] : ''}`}
              onClick={() => onHorizonFilterChange('SHORT_TERM')}
            >
              ⚡ 仅短线(分钟)
            </button>
          </div>
        </div>

        {/* 选中信号时的四维 100 分推演拆解详情卡 */}
        {selectedSig && (
          <div className={Styles['explain-banner']}>
            <div className={Styles['exp-head']}>
              <span>
                🔍 信号白盒推演拆解：{selectedSig.symbol} ·{' '}
                {selectedSig.horizon === 'LONG_TERM' ? '长线天级' : '短线分钟级'} ·{' '}
                {selectedSig.direction === 'LONG' ? '做多' : '做空'} (总分 {selectedSig.total_score}/100)
              </span>
              <button
                type="button"
                className={Styles['f-btn']}
                onClick={() => setSelectedSig(null)}
              >
                收起 ✕
              </button>
            </div>
            <div className={Styles['exp-grid']}>
              <div>
                <strong>① 位置阵地 ({selectedSig.breakdown.location_score}/25)：</strong>
                {selectedSig.breakdown.location_reason}
              </div>
              <div>
                <strong>② 持仓归因 ({selectedSig.breakdown.position_score}/25)：</strong>
                {selectedSig.breakdown.position_reason}
              </div>
              <div>
                <strong>③ 资金真伪 ({selectedSig.breakdown.flow_cvd_score}/25)：</strong>
                {selectedSig.breakdown.flow_cvd_reason}
              </div>
              <div>
                <strong>④ 微观扳机 ({selectedSig.breakdown.trigger_score}/25)：</strong>
                {selectedSig.breakdown.trigger_reason}
              </div>
            </div>
          </div>
        )}

        <div className={Styles['table-head']}>
          <span>触发时间 (UTC+8)</span>
          <span>币种</span>
          <span>等级/总分</span>
          <span>分析周期</span>
          <span>买卖方向</span>
          <span>建议建仓带</span>
          <span>失效止损 / 盈亏比</span>
          <span>实盘结果追踪</span>
          <span>共振核心摘要</span>
        </div>

        <div className={Styles['viewport']} onScroll={onScroll}>
          {signals.length === 0 ? (
            <div className={Styles['empty-box']}>
              当前过滤条件下暂无触发信号（系统启用趋势对齐与右侧扳机硬门控，宁缺毋滥，达标后自动记录并播报音效）
            </div>
          ) : (
            <div className={Styles['virtual-spacer']}>
              <div className={Styles['virtual-slice']}>
                {visibleItems.map((sig) => {
                  const isLong = sig.direction === 'LONG';
                  const outcome = getOutcomeBadge(sig);
                  return (
                    <div
                      key={sig.id}
                      className={Styles['sig-row']}
                      onClick={() => setSelectedSig(sig)}
                    >
                      <span className={Styles['mono']}>{formatDateShort(sig.created_at)}</span>
                      <strong>{sig.symbol}</strong>
                      <span className={sig.grade === 'A' ? Styles['grade-a'] : Styles['grade-b']}>
                        {sig.grade === 'A' ? '⭐A级' : '📌B级'} {sig.total_score}
                      </span>
                      <span>{sig.horizon === 'LONG_TERM' ? '📅长线(天)' : '⚡短线(分)'}</span>
                      <span className={isLong ? Styles['dir-long'] : Styles['dir-short']}>
                        {isLong ? '▲ 做多' : '▼ 做空'}
                      </span>
                      <span className={Styles['mono']}>
                        ${formatCryptoPrice(sig.entry_low)}~{formatCryptoPrice(sig.entry_high)}
                      </span>
                      <span className={Styles['mono']}>
                        SL:${formatCryptoPrice(sig.stop_loss)} / {Number(sig.risk_reward || 0).toFixed(2)}R
                      </span>
                      <span>
                        <span className={`${Styles['outcome-pill']} ${outcome.cls}`}>
                          {outcome.text}
                        </span>
                      </span>
                      <span className={Styles['summary-ellipsis']} title={sig.summary}>
                        {sig.summary}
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
