/**
 * 单周期（长线天级 / 短线分钟级）四维共振作战决策卡片
 * 防抖动优化：
 * 1. 全卡片采用严格固定行高单行槽位（趋势状态与对敲告警收拢至独立定高状态栏，彻底消除换行跳动与条件挂载高度差）；
 * 2. 所有动态数值区（多空分差、总分、止盈止损、维度得分、复制按钮）锁定固定宽度与等宽数字 (tabular-nums)，文字更新零位移。
 */
import React, { useState } from 'react';
import type { HorizonVerdictData } from '../../../types/market';
import { formatCryptoPrice } from '../../../utils/formatters';
import { InfoTooltip } from '../../common/InfoTooltip/InfoTooltip';
import Styles from './HorizonVerdictCard.module.less';

interface HorizonVerdictCardProps {
  verdict: HorizonVerdictData;
  livePrice?: number;
}

export const HorizonVerdictCard: React.FC<HorizonVerdictCardProps> = React.memo(
  ({ verdict, livePrice }) => {
    const [copied, setCopied] = useState(false);

    const isLong = verdict.direction === 'LONG';
    const isWait = verdict.grade === 'WAIT';
    const isLongTerm = verdict.horizon === 'LONG_TERM';
    const bd = verdict.breakdown;
    const displayPrice = livePrice && livePrice > 0 ? livePrice : verdict.current_price;
    const rrFixed = Number(verdict.risk_reward || 0).toFixed(2);

    const borderCls = isWait
      ? Styles['border-wait']
      : isLong
        ? Styles['border-long']
        : Styles['border-short'];

    const pillCls = isWait
      ? Styles['pill-wait']
      : isLong
        ? Styles['pill-long']
        : Styles['pill-short'];

    const handleCopyPlan = () => {
      const hz = isLongTerm ? '长线(天级)' : '短线(分钟级)';
      const dir = isLong ? '做多' : '做空';
      const text = `[${verdict.symbol} ${hz}${dir}参考 · ${verdict.total_score}分] 建仓区间: $${formatCryptoPrice(verdict.entry_low)} ~ $${formatCryptoPrice(verdict.entry_high)} | 止损: $${formatCryptoPrice(verdict.stop_loss)} | 止盈 TP1: $${formatCryptoPrice(verdict.take_profit_1)} / TP2: $${formatCryptoPrice(verdict.take_profit_2)} (盈亏比 1:${rrFixed}R)`;
      navigator.clipboard?.writeText(text).catch(() => {});
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    };

    const dims = [
      { name: '① 位置阵地', score: bd.location_score, reason: bd.location_reason },
      { name: '② 持仓归因', score: bd.position_score, reason: bd.position_reason },
      { name: '③ 资金真伪', score: bd.flow_cvd_score, reason: bd.flow_cvd_reason },
      { name: '④ 微观扳机', score: bd.trigger_score, reason: bd.trigger_reason },
    ];

    return (
      <div
        className={`${Styles['verdict-card-root']} ${borderCls}`}
        style={{ '--score-pct': `${verdict.total_score}%` } as React.CSSProperties}
      >
        {/* 第 1 行：固定单行标题 + 结论胶囊 + 定宽复制按钮（永不折行） */}
        <div className={Styles['card-top']}>
          <span className={Styles['horizon-badge']}>
            {isLongTerm
              ? `📅 ${verdict.symbol} 长线波段 (7D)`
              : `⚡ ${verdict.symbol} 短线狙击 (5m)`}
          </span>
          <div className={Styles['top-right']}>
            <span
              className={`${Styles['verdict-pill']} ${pillCls}`}
              title={verdict.action_label}
            >
              {verdict.action_label}
            </span>
            <button
              type="button"
              className={Styles['copy-plan-btn']}
              title="一键复制建仓、止损与止盈点位"
              onClick={handleCopyPlan}
            >
              {copied ? '✓ 已复制' : '📋 复制'}
            </button>
          </div>
        </div>

        {/* 第 2 行：定高单行趋势状态与参考锚点栏（吸收趋势文本变化与对敲告警，避免高度跳变） */}
        <div className={Styles['meta-status-row']}>
          <span className={Styles['trend-tag']} title={verdict.trend_label || ''}>
            📈 {verdict.trend_label || '趋势结构同步中'}
          </span>
          {bd.wash_penalty > 0 ? (
            <span className={Styles['wash-inline-tag']} title={bd.wash_warning}>
              ⚠️ 异常对敲扣减 -{bd.wash_penalty}分
            </span>
          ) : (
            <span className={Styles['anchor-ref']}>
              POC ${formatCryptoPrice(verdict.poc_price)} · ATR ${formatCryptoPrice(verdict.atr)}
            </span>
          )}
        </div>

        {/* 第 3 行：定宽数值共振评分条 */}
        <div className={Styles['score-bar-wrap']}>
          <InfoTooltip termKey="FOUR_DIM_RESONANCE" label="共振评分" />
          <div className={Styles['score-track']}>
            <div className={Styles['score-fill']} />
          </div>
          <span className={Styles['vs-pill']} title="多空双向独立量化打分对比">
            <em className={Styles['c-long']}>多{verdict.long_score}</em>
            <i>:</i>
            <em className={Styles['c-short']}>空{verdict.short_score}</em>
          </span>
          <span className={Styles['score-num']}>
            {verdict.total_score} <small>/100</small>
          </span>
        </div>

        {/* 第 4 行：定高 2×2 核心交易点位矩阵 */}
        <div className={Styles['levels-grid']}>
          <div className={Styles['level-cell']}>
            <div className={Styles['lv-name']}>
              {isLong ? '关注建仓带 (多)' : '关注布防带 (空)'}
            </div>
            <div
              className={`${Styles['lv-val']} ${isLong ? Styles['c-long'] : Styles['c-short']}`}
              title={`$${formatCryptoPrice(verdict.entry_low)} ~ $${formatCryptoPrice(verdict.entry_high)}`}
            >
              ${formatCryptoPrice(verdict.entry_low)} ~ ${formatCryptoPrice(verdict.entry_high)}
            </div>
          </div>

          <div className={Styles['level-cell']}>
            <div className={Styles['lv-name']}>
              <InfoTooltip termKey="ATR_STOP_AND_RR" label="ATR 失效止损" />
            </div>
            <div className={`${Styles['lv-val']} ${Styles['c-short']}`}>
              ${formatCryptoPrice(verdict.stop_loss)}
            </div>
          </div>

          <div className={Styles['level-cell']}>
            <div className={Styles['lv-name']}>目标止盈 TP1 / TP2</div>
            <div
              className={`${Styles['lv-val']} ${Styles['c-long']}`}
              title={`$${formatCryptoPrice(verdict.take_profit_1)} / $${formatCryptoPrice(verdict.take_profit_2)}`}
            >
              ${formatCryptoPrice(verdict.take_profit_1)} / ${formatCryptoPrice(verdict.take_profit_2)}
            </div>
          </div>

          <div className={Styles['level-cell']}>
            <div className={Styles['lv-name']}>盈亏比 · 实时现价</div>
            <div className={`${Styles['lv-val']} ${Styles['c-accent']}`}>
              1:{rrFixed}R · ${formatCryptoPrice(displayPrice)}
            </div>
          </div>
        </div>

        {/* 第 5 行：定高四维拆解进度列表 */}
        <div className={Styles['dim-list']}>
          {dims.map((d) => (
            <div
              key={d.name}
              className={Styles['dim-item']}
              style={{ '--dim-pct': `${Math.round((d.score / 25) * 100)}%` } as React.CSSProperties}
            >
              <div className={Styles['dim-top']}>
                <span className={Styles['dim-title']}>{d.name}</span>
                <span className={Styles['dim-reason']} title={d.reason}>
                  {d.reason}
                </span>
                <span className={Styles['dim-pts']}>{d.score}/25</span>
              </div>
              <div className={Styles['dim-mini-bar']}>
                <div className={Styles['dim-mini-fill']} />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }
);
