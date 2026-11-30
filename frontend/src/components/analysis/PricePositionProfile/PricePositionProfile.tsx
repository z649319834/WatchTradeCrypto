/**
 * 分价位做空（左绿）vs 做多（右红）合约双向分布柱状图面板
 * 支持：
 * 1. 自定义修改价格步长（提供按现价自适应生成的快捷步长胶囊 + 任意数值输入框 + 一键恢复自动步长）；
 * 2. 一键滚动居中定位现价所在价格阶梯与底部档位透视卡片。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PositionProfileData, PriceProfileLevel } from '../../../types/market';
import { formatCryptoPrice, formatUsdCompact } from '../../../utils/formatters';
import { InfoTooltip } from '../../common/InfoTooltip/InfoTooltip';
import { ProfileRowItem } from './ProfileRowItem';
import Styles from './PricePositionProfile.module.less';

interface PricePositionProfileProps {
  profile: PositionProfileData;
  currentPrice: number;
  customBinSize?: number | null;
  onCustomBinSizeChange?: (nextBinSize: number | null) => void;
}

/**
 * 根据当前币种价格量级动态生成 5 个符合 1-2-5 金融习惯的快捷推荐步长
 */
function buildSuggestedSteps(refPrice: number): number[] {
  if (!(refPrice > 0) || !Number.isFinite(refPrice)) {
    return [10, 20, 50, 100, 200];
  }
  const rawCenter = refPrice * 0.0012;
  const exp = Math.floor(Math.log10(rawCenter));
  const candidates: number[] = [];
  for (let e = exp - 1; e <= exp + 2; e++) {
    for (const m of [1, 2, 5]) {
      const val = m * Math.pow(10, e);
      candidates.push(val < 1 ? Number(val.toFixed(6)) : Number(val.toFixed(2)));
    }
  }
  // 选取最接近 rawCenter 的中心索引，截取前后共 5 档
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < candidates.length; i++) {
    const dist = Math.abs(Math.log10(candidates[i]) - Math.log10(rawCenter));
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  const start = Math.max(0, Math.min(candidates.length - 5, bestIdx - 2));
  return candidates.slice(start, start + 5);
}

function formatStepCompact(step: number): string {
  if (step >= 1 && Number.isInteger(step)) {
    return `$${step}`;
  }
  if (step >= 0.01) {
    return `$${step.toFixed(2)}`;
  }
  return `$${step}`;
}

export const PricePositionProfile: React.FC<PricePositionProfileProps> = React.memo(
  ({ profile, currentPrice, customBinSize = null, onCustomBinSizeChange }) => {
    const scrollContainerRef = useRef<HTMLDivElement | null>(null);
    const [stepEditorOpen, setStepEditorOpen] = useState(false);
    const [stepInput, setStepInput] = useState('');
    const [inputHint, setInputHint] = useState('');

    const descendingLevels = useMemo(
      () => [...profile.levels].sort((a, b) => b.price - a.price),
      [profile.levels]
    );

    const suggestedSteps = useMemo(() => buildSuggestedSteps(currentPrice), [currentPrice]);

    const [hoveredLevel, setHoveredLevel] = useState<PriceProfileLevel | null>(null);

    useEffect(() => {
      setStepInput(String(customBinSize ?? profile.bin_size ?? ''));
      setInputHint('');
    }, [customBinSize, profile.bin_size]);

    const currentIdx = useMemo(
      () =>
        descendingLevels.findIndex(
          (lv) => currentPrice >= lv.price && currentPrice < lv.price + profile.bin_size
        ),
      [descendingLevels, currentPrice, profile.bin_size]
    );

    const scrollToCurrentPrice = useCallback(() => {
      const box = scrollContainerRef.current;
      if (!box || descendingLevels.length === 0) return;
      const targetIdx =
        currentIdx >= 0
          ? currentIdx
          : Math.max(
              0,
              descendingLevels.findIndex((l) => l.node_type === 'POC')
            );
      const rowApproxHeight = 26;
      const targetTop = Math.max(0, targetIdx * rowApproxHeight - box.clientHeight / 2 + 20);
      box.scrollTo({ top: targetTop, behavior: 'smooth' });
    }, [currentIdx, descendingLevels]);

    const lastAutoCenterKeyRef = useRef<string>('');

    // 仅在初次加载或用户切换步长时自动居中一次，防止每 5 秒轮询或现价跳动时反复滚动列表引发抖动
    useEffect(() => {
      if (descendingLevels.length === 0) return;
      const key = `${profile.bin_size}:${customBinSize ?? 'auto'}`;
      if (lastAutoCenterKeyRef.current === key) return;
      lastAutoCenterKeyRef.current = key;
      const timer = window.setTimeout(scrollToCurrentPrice, 80);
      return () => window.clearTimeout(timer);
    }, [profile.bin_size, customBinSize, descendingLevels.length, scrollToCurrentPrice]);

    const handleApplyInputStep = (e: React.FormEvent) => {
      e.preventDefault();
      if (!onCustomBinSizeChange) return;
      const val = Number(stepInput);
      if (!Number.isFinite(val) || val <= 0) {
        setInputHint('请输入大于 0 的步长');
        return;
      }
      setInputHint('');
      onCustomBinSizeChange(val);
    };

    const activeInspect =
      hoveredLevel ||
      (currentIdx >= 0 ? descendingLevels[currentIdx] : null) ||
      descendingLevels.find((l) => l.node_type === 'POC') ||
      descendingLevels[0];

    const isCustomActive = customBinSize !== null && customBinSize > 0;

    return (
      <div className={Styles['position-profile-root']}>
        <div className={Styles['profile-header']}>
          <InfoTooltip termKey="PRICE_POSITION_PROFILE" label={<strong>分价多空筹码分布</strong>} />
          <div className={Styles['header-right']}>
            <button
              type="button"
              className={`${Styles['step-trigger-btn']} ${
                isCustomActive || stepEditorOpen ? Styles['step-trigger-active'] : ''
              }`}
              title="点击修改价格分档步长"
              onClick={() => setStepEditorOpen((v) => !v)}
            >
              <span>
                {isCustomActive ? '自定义步长' : '步长'} ${formatCryptoPrice(profile.bin_size)}
              </span>
              <span className={Styles['step-caret']}>{stepEditorOpen ? '▴' : '✎'}</span>
            </button>
            <button
              type="button"
              className={Styles['center-btn']}
              title="滚动居中定位当前现价档位"
              onClick={scrollToCurrentPrice}
            >
              🎯 现价
            </button>
          </div>
        </div>

        {stepEditorOpen && onCustomBinSizeChange && (
          <div className={Styles['step-editor-box']}>
            <div className={Styles['preset-row']}>
              <button
                type="button"
                className={`${Styles['preset-chip']} ${!isCustomActive ? Styles['preset-chip-active'] : ''}`}
                onClick={() => {
                  setInputHint('');
                  onCustomBinSizeChange(null);
                }}
              >
                自动
              </button>
              {suggestedSteps.map((st) => {
                const selected =
                  isCustomActive && Math.abs((customBinSize ?? 0) - st) < st * 0.001;
                return (
                  <button
                    key={st}
                    type="button"
                    className={`${Styles['preset-chip']} ${selected ? Styles['preset-chip-active'] : ''}`}
                    onClick={() => {
                      setInputHint('');
                      setStepInput(String(st));
                      onCustomBinSizeChange(st);
                    }}
                  >
                    {formatStepCompact(st)}
                  </button>
                );
              })}
            </div>

            <form className={Styles['custom-step-form']} onSubmit={handleApplyInputStep}>
              <span className={Styles['form-prefix']}>自定义 $</span>
              <input
                type="number"
                step="any"
                min="0.000001"
                className={Styles['step-input']}
                placeholder="输入任意步长"
                value={stepInput}
                onChange={(e) => setStepInput(e.target.value)}
              />
              <button type="submit" className={Styles['apply-btn']}>
                应用
              </button>
              {isCustomActive && (
                <button
                  type="button"
                  className={Styles['reset-step-btn']}
                  onClick={() => {
                    setInputHint('');
                    onCustomBinSizeChange(null);
                  }}
                >
                  重置
                </button>
              )}
            </form>
            {inputHint && <div className={Styles['step-hint-err']}>{inputHint}</div>}
          </div>
        )}

        <div className={Styles['axis-caption']}>
          <span className={Styles['cap-short']}>🟢 空单建仓</span>
          <span className={Styles['cap-mid']}>价格档位 ({descendingLevels.length}档)</span>
          <span className={Styles['cap-long']}>多单建仓 🔴</span>
        </div>

        <div ref={scrollContainerRef} className={Styles['levels-scroll']}>
          {descendingLevels.map((lv, idx) => (
            <ProfileRowItem
              key={lv.price}
              level={lv}
              isCurrentPriceBin={idx === currentIdx}
              onHover={setHoveredLevel}
            />
          ))}
        </div>

        {activeInspect && (
          <div className={Styles['hover-inspector']}>
            <div className={Styles['insp-head']}>
              <span>
                ${formatCryptoPrice(activeInspect.price)}
                {activeInspect.node_type === 'POC'
                  ? ' · 🎯 POC核心'
                  : activeInspect.node_type === 'HVN'
                    ? ' · ⛰️ 密集峰'
                    : ''}
                {activeInspect.wall
                  ? ` · 🛡️真墙 ${formatUsdCompact(activeInspect.wall.visible_usd)}`
                  : ''}
              </span>
              <span
                className={activeInspect.net_usd >= 0 ? Styles['net-long'] : Styles['net-short']}
              >
                净{activeInspect.net_usd >= 0 ? '多' : '空'}{' '}
                {formatUsdCompact(activeInspect.net_usd, true)}
              </span>
            </div>
            <div className={Styles['insp-sub']}>
              <span>
                多 {formatUsdCompact(activeInspect.long_usd)} ({activeInspect.long_pct}%)
              </span>
              <span>
                空 {formatUsdCompact(activeInspect.short_usd)} ({activeInspect.short_pct}%)
              </span>
            </div>
          </div>
        )}
      </div>
    );
  }
);
