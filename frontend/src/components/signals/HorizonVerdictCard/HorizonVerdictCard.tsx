/**
 * 单周期（长线天级 / 短线分钟级）四维共振作战决策卡片
 * 明确输出多空建议方向、建仓价格带、ATR 动态失效止损价、TP1/TP2 止盈目标及四维得分拆解。
 */
import React from 'react';
import type { HorizonVerdictData } from '../../../types/market';
import { formatCryptoPrice } from '../../../utils/formatters';
import { InfoTooltip } from '../../common/InfoTooltip/InfoTooltip';
import Styles from './HorizonVerdictCard.module.less';

interface HorizonVerdictCardProps {
  verdict: HorizonVerdictData;
}

export const HorizonVerdictCard: React.FC<HorizonVerdictCardProps> = React.memo(({ verdict }) => {
  const isLong = verdict.direction === 'LONG';
  const isLongTerm = verdict.horizon === 'LONG_TERM';
  const bd = verdict.breakdown;

  return (
    <div
      className={`${Styles['verdict-card-root']} ${
        isLong ? Styles['border-long'] : Styles['border-short']
      }`}
      style={{ '--score-pct': `${verdict.total_score}%` } as React.CSSProperties}
    >
      <div className={Styles['card-top']}>
        <span className={Styles['horizon-badge']}>
          {isLongTerm
            ? `🟢 ${verdict.symbol} 长线波段决策 (以天为单位)`
            : `🟡 ${verdict.symbol} 短线狙击决策 (以分钟为单位)`}
        </span>
        <span className={`${Styles['verdict-pill']} ${isLong ? Styles['pill-long'] : Styles['pill-short']}`}>
          {verdict.action_label}
        </span>
      </div>

      <div className={Styles['score-bar-wrap']}>
        <InfoTooltip termKey="FOUR_DIM_RESONANCE" label="四维共振总分" />
        <div className={Styles['score-track']}>
          <div className={Styles['score-fill']} />
        </div>
        <span className={Styles['score-num']}>{verdict.total_score} / 100</span>
      </div>

      <div className={Styles['levels-grid']}>
        <div className={Styles['level-cell']}>
          <div className={Styles['lv-name']}>
            {isLong ? '🟢 建议做多建仓区间' : '🔴 建议做空布防区间'}
          </div>
          <div className={`${Styles['lv-val']} ${isLong ? Styles['c-long'] : Styles['c-short']}`}>
            ${formatCryptoPrice(verdict.entry_low)} ~ ${formatCryptoPrice(verdict.entry_high)}
          </div>
        </div>

        <div className={Styles['level-cell']}>
          <div className={Styles['lv-name']}>
            <InfoTooltip termKey="ATR_STOP_AND_RR" label="ATR 失效保护止损价" />
          </div>
          <div className={`${Styles['lv-val']} ${Styles['c-short']}`}>
            ${formatCryptoPrice(verdict.stop_loss)}
          </div>
        </div>

        <div className={Styles['level-cell']}>
          <div className={Styles['lv-name']}>第一 / 第二止盈目标 (TP1 / TP2)</div>
          <div className={`${Styles['lv-val']} ${Styles['c-long']}`}>
            ${formatCryptoPrice(verdict.take_profit_1)} / ${formatCryptoPrice(verdict.take_profit_2)}
          </div>
        </div>

        <div className={Styles['level-cell']}>
          <div className={Styles['lv-name']}>预期风险回报比 (R:R) · 当前现价</div>
          <div className={`${Styles['lv-val']} ${Styles['c-accent']}`}>
            1 : {verdict.risk_reward}R · 现价 ${formatCryptoPrice(verdict.current_price)}
          </div>
        </div>
      </div>

      {bd.wash_penalty > 0 && <div className={Styles['wash-alert']}>{bd.wash_warning}</div>}

      <div className={Styles['dim-list']}>
        <div className={Styles['dim-item']}>
          <span>① 位置阵地：{bd.location_reason}</span>
          <span className={Styles['dim-pts']}>{bd.location_score}/25</span>
        </div>
        <div className={Styles['dim-item']}>
          <span>② 持仓归因：{bd.position_reason}</span>
          <span className={Styles['dim-pts']}>{bd.position_score}/25</span>
        </div>
        <div className={Styles['dim-item']}>
          <span>③ 资金真伪：{bd.flow_cvd_reason}</span>
          <span className={Styles['dim-pts']}>{bd.flow_cvd_score}/25</span>
        </div>
        <div className={Styles['dim-item']}>
          <span>④ 微观扳机：{bd.trigger_reason}</span>
          <span className={Styles['dim-pts']}>{bd.trigger_score}/25</span>
        </div>
      </div>
    </div>
  );
});
