/**
 * 全局右上角实时悬浮通知提醒栈 (GlobalToastContainer)
 * 实时响应巨鲸加减仓异动、大额主动买卖聚簇扫盘及高分共振买卖信号：
 * - 支持鼠标移入暂停 6.5 秒自动消失计时器；
 * - 点击任意提醒卡片自动切换至该币种并路由跳转到对应功能页面（巨鲸页/流水页/信号页）。
 */
import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useGlobalAlerts } from '../../../context/GlobalAlertContext';
import { useGlobalSettings } from '../../../context/GlobalSettingsContext';
import type { GlobalAlertNotification } from '../../../types/market';
import { formatTimeHms } from '../../../utils/formatters';
import Styles from './GlobalToastContainer.module.less';

interface SingleToastItemProps {
  item: GlobalAlertNotification;
  onDismiss: (id: string) => void;
  onNavigate: (item: GlobalAlertNotification) => void;
}

const SingleToastItem: React.FC<SingleToastItemProps> = React.memo(({ item, onDismiss, onNavigate }) => {
  const [hovered, setHovered] = useState(false);

  useEffect(() => {
    if (hovered) return;
    const timer = window.setTimeout(() => {
      onDismiss(item.id);
    }, 6500);
    return () => window.clearTimeout(timer);
  }, [hovered, item.id, item.count, onDismiss]);

  const accentClass =
    item.accent === 'whale'
      ? Styles['accent-whale']
      : item.accent === 'long'
        ? Styles['accent-long']
        : item.accent === 'short'
          ? Styles['accent-short']
          : Styles['accent-gold'];

  return (
    <div
      className={`${Styles['toast-card']} ${accentClass}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={() => onNavigate(item)}
    >
      <div className={Styles['toast-head']}>
        <span className={Styles['toast-title']}>{item.title}</span>
        <div className={Styles['head-meta']}>
          {item.count > 1 && <span className={Styles['merge-badge']}>×{item.count} 连发</span>}
          <button
            type="button"
            className={Styles['close-btn']}
            aria-label="关闭提醒"
            onClick={(e) => {
              e.stopPropagation();
              onDismiss(item.id);
            }}
          >
            ✕
          </button>
        </div>
      </div>
      <div className={Styles['toast-body']}>{item.detail}</div>
      <div className={Styles['toast-foot']}>
        <span>{formatTimeHms(item.timestamp)}</span>
        <span className={Styles['jump-hint']}>点击查看详情 →</span>
      </div>
    </div>
  );
});

export const GlobalToastContainer: React.FC = () => {
  const { activeToasts, dismissToast } = useGlobalAlerts();
  const { setActiveSymbol } = useGlobalSettings();
  const navigate = useNavigate();

  const handleCardClick = (item: GlobalAlertNotification) => {
    if (item.symbol) {
      setActiveSymbol(item.symbol);
    }
    navigate(item.targetRoute);
    dismissToast(item.id);
  };

  if (activeToasts.length === 0) return null;

  return (
    <div className={Styles['toast-stack-root']}>
      {activeToasts.map((toast) => (
        <SingleToastItem
          key={toast.id}
          item={toast}
          onDismiss={dismissToast}
          onNavigate={handleCardClick}
        />
      ))}
    </div>
  );
};
