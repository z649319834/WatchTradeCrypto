/**
 * 顶部实时异动播报栏 (GlobalToastContainer)
 * 特性：
 * 1. 取消循环跑马灯动画，始终按时间倒序静态展示最新实时异动（最新一条固定置顶在最左侧）；
 * 2. 超出容量自动淘汰旧数据、直接替换为最新数据；无实时异动时保持空白清爽；
 * 3. 点击任意异动胶囊自动切换至对应币种并直达详情页面。
 */
import React from 'react';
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

  if (!alertPrefs.toastEnabled) return null;

  const handleItemClick = (item: GlobalAlertNotification) => {
    if (item.symbol) {
      setActiveSymbol(item.symbol);
    }
    navigate(item.targetRoute);
  };

  return (
    <div className={Styles['broadcast-bar-root']}>
      <div className={Styles['left-badge']}>
        <span
          className={`${Styles['pulse-dot']} ${
            activeToasts.length === 0 ? Styles['pulse-dot-idle'] : ''
          }`}
        />
        <span>实时播报</span>
      </div>

      <div className={Styles['broadcast-viewport']}>
        {activeToasts.map((item, idx) => {
          const accentCls =
            item.accent === 'whale'
              ? Styles['tag-whale']
              : item.accent === 'long'
                ? Styles['tag-long']
                : item.accent === 'short'
                  ? Styles['tag-short']
                  : Styles['tag-gold'];
          const timeStr = formatTimeHms(item.timestamp);
          const hoverTip = `${item.title} · ${item.detail} (${timeStr} 点击查看)`;
          return (
            <button
              key={`${item.id}_${item.timestamp}`}
              type="button"
              title={hoverTip}
              className={`${Styles['broadcast-item']} ${idx === 0 ? Styles['broadcast-item-latest'] : ''}`}
              onClick={() => handleItemClick(item)}
            >
              <span className={Styles['item-time']}>{timeStr}</span>
              <span className={`${Styles['item-badge']} ${accentCls}`}>{item.title}</span>
              {item.count > 1 && <span className={Styles['merge-count']}>×{item.count}</span>}
            </button>
          );
        })}
      </div>

      <div className={Styles['right-actions']}>
        {activeToasts.length > 0 && (
          <button
            type="button"
            className={Styles['bar-btn']}
            title="清空当前实时播报"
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
