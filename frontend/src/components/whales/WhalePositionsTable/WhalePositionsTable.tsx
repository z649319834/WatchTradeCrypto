/**
 * 实名巨鲸与高胜率聪明钱当前合约持仓排行榜
 * 支持点击单个巨鲸行过滤右侧调仓时间轴，清晰展示开仓均价、强平价与浮盈亏。
 */
import React from 'react';
import type { WhalePositionItem } from '../../../types/market';
import {
  formatCryptoPrice,
  formatUsdCompact,
  formatWhaleAction,
  shortenAddress,
} from '../../../utils/formatters';
import { InfoTooltip } from '../../common/InfoTooltip/InfoTooltip';
import Styles from './WhalePositionsTable.module.less';

interface WhalePositionsTableProps {
  positions: WhalePositionItem[];
  onlyCurrentSymbol: boolean;
  activeSymbol: string;
  onScopeToggle: (onlyCurr: boolean) => void;
  selectedAddress: string | null;
  onSelectAddress: (addr: string | null) => void;
}

export const WhalePositionsTable: React.FC<WhalePositionsTableProps> = React.memo(
  ({
    positions,
    onlyCurrentSymbol,
    activeSymbol,
    onScopeToggle,
    selectedAddress,
    onSelectAddress,
  }) => {
    return (
      <div className={Styles['whale-table-root']}>
        <div className={Styles['table-toolbar']}>
          <InfoTooltip
            termKey="ONCHAIN_WHALE_TRACKER"
            label={<strong>链上实名巨鲸 &amp; 聪明钱持仓榜单</strong>}
          />
          <div className={Styles['scope-btns']}>
            <button
              type="button"
              className={`${Styles['scope-btn']} ${!onlyCurrentSymbol ? Styles['scope-btn-active'] : ''}`}
              onClick={() => onScopeToggle(false)}
            >
              全部监控币种
            </button>
            <button
              type="button"
              className={`${Styles['scope-btn']} ${onlyCurrentSymbol ? Styles['scope-btn-active'] : ''}`}
              onClick={() => onScopeToggle(true)}
            >
              仅看 {activeSymbol}
            </button>
          </div>
        </div>

        <div className={Styles['head-row']}>
          <span>巨鲸地址 / 历史胜率</span>
          <span>币种</span>
          <span>方向 / 杠杆</span>
          <span>持仓名义价值</span>
          <span>开仓均价</span>
          <span>强平爆仓价</span>
          <span>未实现盈亏</span>
          <span>最新动向</span>
        </div>

        <div className={Styles['body-scroll']}>
          {positions.length === 0 ? (
            <div className={Styles['empty-state']}>当前过滤范围内暂无巨鲸活跃持仓</div>
          ) : (
            positions.map((pos) => {
              const isSelected = selectedAddress === pos.address;
              const isLong = pos.side === 'LONG';
              return (
                <div
                  key={`${pos.address}_${pos.symbol}`}
                  className={`${Styles['pos-row']} ${isSelected ? Styles['pos-row-selected'] : ''}`}
                  onClick={() => onSelectAddress(isSelected ? null : pos.address)}
                >
                  <div className={Styles['addr-cell']}>
                    <span className={Styles['whale-name']}>
                      {pos.label} ({Math.round(pos.win_rate * 100)}%)
                    </span>
                    <span className={Styles['whale-addr']}>{shortenAddress(pos.address)}</span>
                  </div>
                  <span className={Styles['mono-val']}>{pos.symbol.replace('USDT', '')}</span>
                  <span className={isLong ? Styles['dir-long'] : Styles['dir-short']}>
                    {isLong ? '🟢 做多' : '🔴 做空'} {pos.leverage}x
                  </span>
                  <strong className={Styles['mono-val']}>{formatUsdCompact(pos.position_usd)}</strong>
                  <span className={Styles['mono-val']}>${formatCryptoPrice(pos.entry_price)}</span>
                  <span className={Styles['mono-val']}>
                    {pos.liquidation_price ? `$${formatCryptoPrice(pos.liquidation_price)}` : '全仓充裕'}
                  </span>
                  <span
                    className={`${Styles['mono-val']} ${
                      pos.unrealized_pnl >= 0 ? Styles['dir-long'] : Styles['dir-short']
                    }`}
                  >
                    {formatUsdCompact(pos.unrealized_pnl, true)}
                  </span>
                  <span className={Styles['action-chip']}>{formatWhaleAction(pos.latest_action)}</span>
                </div>
              );
            })
          )}
        </div>
      </div>
    );
  }
);
