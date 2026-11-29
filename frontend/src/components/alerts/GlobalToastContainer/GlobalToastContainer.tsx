/**
 * 顶部极简跑马灯滚动播报栏 (GlobalToastContainer)
 * 仅展示精炼短标题（如“🟢 BTC现货大额买入”、“🐋 BTC巨鲸加仓空单”），
 * 具体金额与点位收纳进鼠标悬停提示 (title) 中，视觉清爽一眼可读。
 */
import React, { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useGlobalAlerts } from '../../../context/GlobalAlertContext';
import { useGlobalSettings } from '../../../context/GlobalSettingsContext';
import type { GlobalAlertNotification } from '../../../types/market';
import { formatTimeHms } from '../../../utils/formatters';
import Styles from './GlobalToastContainer.module.less';

export const GlobalToastContainer: React.FC = () => {
  const { activeToasts, clearAllToasts } = useGlobalAlerts();
  const { alertPrefs, updateAlertPrefs, setActiveSymbol } = useGlobalSettings();
  const navigate = useNavigate();

  const displayItems = useMemo<GlobalAlertNotification[]>(() => {
    if (activeToasts.length > 0) return activeToasts;
    return [
      {
        id: 'idle_live_monitor',
        category: 'RESONANCE_SIGNAL',
        symbol: '',
        title: '📡 实盘异动实时监听中',
        detail: '大额买入卖出、强平爆仓、巨鲸调仓与共振信号触发时自动播报',
        accent: 'gold',
        targetRoute: '/trade-flow',
        count: 1,
        timestamp: Date.now(),
      },
    ];
  }, [activeToasts]);

  if (!alertPrefs.toastEnabled) return null;

  const handleItemClick = (item: GlobalAlertNotification) => {
    if (item.symbol) {
      setActiveSymbol(item.symbol);
    }
    navigate(item.targetRoute);
  };

  // 若条目较少则重复填充至足够宽度，保证横向循环衔接自然不空旷
  const repeatFactor = displayItems.length < 4 ? 4 : 2;
  const loopTrack: GlobalAlertNotification[] = [];
  for (let i = 0; i < repeatFactor; i++) {
    loopTrack.push(...displayItems);
  }
  const durationSec = Math.max(18, loopTrack.length * 2.8);

  return (
    <div
      className={Styles['marquee-bar-root']}
      style={{ '--marquee-duration': `${durationSec}s` } as React.CSSProperties}
    >
      <div className={Styles['left-badge']}>
        <span className={Styles['pulse-dot']} />
        <span>异动播报</span>
      </div>

      <div className={Styles['marquee-viewport']}>
        <div className={Styles['marquee-track']}>
          {loopTrack.map((item, idx) => {
            const accentCls =
              item.accent === 'whale'
                ? Styles['tag-whale']
                : item.accent === 'long'
                  ? Styles['tag-long']
                  : item.accent === 'short'
                    ? Styles['tag-short']
                    : Styles['tag-gold'];
            const hoverTip = item.symbol
              ? `${item.title} · ${item.detail} (${formatTimeHms(item.timestamp)} 点击查看)`
              : item.detail;
            return (
              <button
                key={`${item.id}_${idx}`}
                type="button"
                title={hoverTip}
                className={Styles['marquee-item']}
                onClick={() => handleItemClick(item)}
              >
                <span className={`${Styles['item-badge']} ${accentCls}`}>{item.title}</span>
                {item.count > 1 && <span className={Styles['merge-count']}>×{item.count}</span>}
              </button>
            );
          })}
        </div>
      </div>

      <div className={Styles['right-actions']}>
        {activeToasts.length > 0 && (
          <button
            type="button"
            className={Styles['bar-btn']}
            title="清空当前播报"
            onClick={clearAllToasts}
          >
            清空
          </button>
        )}
        <button
          type="button"
          className={Styles['bar-btn']}
          title="隐藏播报栏（可在顶栏 📢 按钮重新开启）"
          onClick={() => updateAlertPrefs({ toastEnabled: false })}
        >
          ✕
        </button>
      </div>
    </div>
  );
};
