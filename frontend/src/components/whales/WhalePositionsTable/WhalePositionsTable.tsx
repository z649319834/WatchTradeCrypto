/**
 * 实名巨鲸与高胜率聪明钱当前合约持仓排行榜
 * 支持一键复制钱包地址、点击行联动右侧异动时间轴过滤。
 */
import React, { useState } from 'react';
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
    const [copiedKey, setCopiedKey] = useState<string>('');

    const handleCopyAddr = (e: React.MouseEvent, addr: string, key: string) => {
      e.stopPropagation();
      navigator.clipboard?.writeText(addr).catch(() => { });
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? '' : curr));
      }, 1500);
    };

    return (
      <div className={Styles['whale-table-root']}>
        <div className={Styles['table-toolbar']}>
          <InfoTooltip
            termKey="ONCHAIN_WHALE_TRACKER"
            label={<strong>Hyperliquid 实名巨鲸实盘持仓榜</strong>}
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
              仅看 {activeSymbol.replace('USDT', '')}
            </button>
          </div>
        </div>

        <div className={Styles['head-row']}>
          <span>巨鲸席位 / 胜率</span>
          <span>币种</span>
          <span>方向/杠杆</span>
          <span>仓位价值</span>
          <span>开仓均价</span>
          <span>强平价</span>
          <span>未实现盈亏</span>
          <span>状态</span>
        </div>

        <div className={Styles['body-scroll']}>
          {positions.length === 0 ? (
            <div className={Styles['empty-state']}>当前过滤范围内暂无巨鲸活跃持仓</div>
          ) : (
            positions.map((pos) => {
              const rowKey = `${pos.address}_${pos.symbol}`;
              const isSelected = selectedAddress === pos.address;
              const isLong = pos.side === 'LONG';
              return (
                <div
                  key={rowKey}
                  className={`${Styles['pos-row']} ${isSelected ? Styles['pos-row-selected'] : ''}`}
                  title="点击筛选该巨鲸调仓异动记录"
                  onClick={() => onSelectAddress(isSelected ? null : pos.address)}
                >
                  <div className={Styles['addr-cell']}>
                    <span className={Styles['whale-name']}>
                      {pos.label} · {Math.round(pos.win_rate * 100)}%
                    </span>
                    <div className={Styles['addr-line']}>
                      <span className={Styles['whale-addr']}>{shortenAddress(pos.address)}</span>
                      <button
                        type="button"
                        className={Styles['copy-btn']}
                        title="复制完整链上地址"
                        onClick={(e) => handleCopyAddr(e, pos.address, rowKey)}
                      >
                        {copiedKey === rowKey ? '✓' : '📋'}
                      </button>
                    </div>
                  </div>
                  <strong className={Styles['mono-val']}>{pos.symbol.replace('USDT', '')}</strong>
                  <span className={isLong ? Styles['dir-long'] : Styles['dir-short']}>
                    {isLong ? '多' : '空'} {pos.leverage}x
                  </span>
                  <strong className={Styles['mono-val']}>{formatUsdCompact(pos.position_usd)}</strong>
                  <span className={Styles['mono-val']}>${formatCryptoPrice(pos.entry_price)}</span>
                  <span className={Styles['mono-val']}>
                    {pos.liquidation_price ? `$${formatCryptoPrice(pos.liquidation_price)}` : '全仓'}
                  </span>
                  <span
                    className={`${Styles['mono-val']} ${pos.unrealized_pnl >= 0 ? Styles['dir-long'] : Styles['dir-short']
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
