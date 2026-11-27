/**
 * 通用交互式三段式白话指标提示组件 (InfoTooltip)
 * 支持从集中词典 METRIC_TOOLTIPS 按 key 自动读取【指标含义 / 计算依据 / 实战口诀】，
 * 并通过 Portal + 视口自适应边界检测防止被父面板裁切。
 */
import React, { useCallback, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { METRIC_TOOLTIPS, type MetricTooltipEntry } from '../../../constants/metricTooltips';
import Styles from './InfoTooltip.module.less';
import PortalStyles from './TooltipPortalCard.module.less';

interface InfoTooltipProps {
  termKey?: string;
  customEntry?: MetricTooltipEntry;
  label?: React.ReactNode;
}

export const InfoTooltip: React.FC<InfoTooltipProps> = React.memo(({ termKey, customEntry, label }) => {
  const entry = customEntry || (termKey ? METRIC_TOOLTIPS[termKey] : undefined);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [coords, setCoords] = useState({ x: 0, y: 0 });

  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cardWidth = 320;
    const cardHeight = 175;
    let x = rect.left + rect.width / 2 - cardWidth / 2;
    x = Math.max(12, Math.min(window.innerWidth - cardWidth - 12, x));

    let y = rect.bottom + 8;
    if (y + cardHeight > window.innerHeight - 12) {
      y = Math.max(12, rect.top - cardHeight - 8);
    }
    setCoords({ x: Math.round(x), y: Math.round(y) });
  }, []);

  const handleEnter = useCallback(() => {
    updatePosition();
    setVisible(true);
  }, [updatePosition]);

  const handleLeave = useCallback(() => {
    setVisible(false);
  }, []);

  if (!entry) {
    return label ? <span>{label}</span> : null;
  }

  return (
    <span className={Styles['info-tooltip-root']}>
      {label && <span className={Styles['label-text']}>{label}</span>}
      <button
        ref={triggerRef}
        type="button"
        className={Styles['trigger-badge']}
        aria-label={`查看 ${entry.title} 说明`}
        onMouseEnter={handleEnter}
        onMouseLeave={handleLeave}
        onFocus={handleEnter}
        onBlur={handleLeave}
      >
        ?
      </button>
      {visible &&
        createPortal(
          <div
            className={PortalStyles['tooltip-portal-root']}
            style={
              {
                '--tip-x': `${coords.x}px`,
                '--tip-y': `${coords.y}px`,
              } as React.CSSProperties
            }
          >
            <div className={PortalStyles['tip-title']}>{entry.title}</div>
            <div className={PortalStyles['tip-section']}>
              <span className={PortalStyles['tag-label']}>含义</span>
              {entry.meaning}
            </div>
            <div className={PortalStyles['tip-section']}>
              <span className={PortalStyles['tag-label']}>依据</span>
              {entry.source}
            </div>
            <div className={PortalStyles['tip-section']}>
              <span className={`${PortalStyles['tag-label']} ${PortalStyles['guide-tag']}`}>实战口诀</span>
              {entry.guide}
            </div>
          </div>,
          document.body
        )}
    </span>
  );
});
