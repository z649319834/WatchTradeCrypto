/**
 * TradingView Lightweight Charts 分时 / 多周期 K 线与双 CVD 背离联动双图组件
 * 核心能力：
 * 1. 支持【分时 (面积走势图) / 1分 / 5分 / 15分 / 1小时 / 4小时 / 日线】7 档周期一键切换；
 * 2. 轮询更新时锁定保留用户当前缩放/拖拽视野，绝不重置闪烁；
 * 3. 接收实时 WebSocket 报价驱动最右侧未收盘 K 线 / 分时线丝滑实时跳动，彻底消除现价与 K 线脱节；
 * 4. 全面对齐北京时间 (UTC+8)，日线自动按 YYYY-MM-DD 日期刻度展示，分时/分钟/小时线按时分刻度展示。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ColorType,
  CrosshairMode,
  LineStyle,
  createChart,
  type BusinessDay,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type SeriesMarker,
  type Time,
} from 'lightweight-charts';
import type {
  ChartTimeframeOption,
  DualCvdPoint,
  KlineChartPoint,
  TradingSignalItem,
} from '../../../types/market';
import { formatCryptoPrice } from '../../../utils/formatters';
import { InfoTooltip } from '../../common/InfoTooltip/InfoTooltip';
import Styles from './KlineSignalChart.module.less';

export const CHART_TIMEFRAME_ITEMS: Array<{ key: ChartTimeframeOption; label: string }> = [
  { key: 'time', label: '分时' },
  { key: '1m', label: '1分' },
  { key: '5m', label: '5分' },
  { key: '15m', label: '15分' },
  { key: '1h', label: '1小时' },
  { key: '4h', label: '4小时' },
  { key: '1d', label: '日线' },
];

type SignalMarkerMode = 'SMART' | 'GRADE_A' | 'HIDDEN';
const MARKER_MODE_STORAGE_KEY = 'wtc_kline_marker_mode';

interface KlineSignalChartProps {
  symbol: string;
  chartMode: ChartTimeframeOption;
  onChartModeChange: (mode: ChartTimeframeOption) => void;
  klines: KlineChartPoint[];
  livePrice?: number;
  cvdSeries: DualCvdPoint[];
  cvdSummaryText: string;
  pocPrice: number;
  vahPrice: number;
  valPrice: number;
  signals: TradingSignalItem[];
}

/** TradingView Lightweight Charts 默认按 UTC+0 渲染秒级时间戳，偏移 +8 小时对齐北京时间 (UTC+8) */
const BEIJING_OFFSET_SEC = 8 * 3600;

function toBeijingDateStr(utcSec: number): string {
  const d = new Date((utcSec + BEIJING_OFFSET_SEC) * 1000);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${da}`;
}

function formatBeijingChartTime(timeVal: Time): string {
  if (typeof timeVal === 'string') {
    return `${timeVal} (日线 · 北京时间)`;
  }
  if (typeof timeVal === 'object' && timeVal !== null && 'year' in timeVal) {
    const bd = timeVal as BusinessDay;
    const mo = String(bd.month).padStart(2, '0');
    const da = String(bd.day).padStart(2, '0');
    return `${bd.year}-${mo}-${da} (日线 · 北京时间)`;
  }
  const bjShiftedSec = Number(timeVal);
  const d = new Date(bjShiftedSec * 1000);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${y}-${mo}-${da} ${hh}:${mm} (北京时间)`;
}

export const KlineSignalChart: React.FC<KlineSignalChartProps> = React.memo(
  ({
    symbol,
    chartMode,
    onChartModeChange,
    klines,
    livePrice,
    cvdSeries,
    cvdSummaryText,
    pocPrice,
    vahPrice,
    valPrice,
    signals,
  }) => {
    const mainContainerRef = useRef<HTMLDivElement | null>(null);
    const subContainerRef = useRef<HTMLDivElement | null>(null);

    const mainChartRef = useRef<IChartApi | null>(null);
    const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
    const areaSeriesRef = useRef<ISeriesApi<'Area'> | null>(null);
    const priceLineHostRef = useRef<ISeriesApi<'Candlestick'> | ISeriesApi<'Area'> | null>(null);
    const priceLinesRef = useRef<IPriceLine[]>([]);

    const subChartRef = useRef<IChartApi | null>(null);
    const spotLineRef = useRef<ISeriesApi<'Line'> | null>(null);
    const perpLineRef = useRef<ISeriesApi<'Line'> | null>(null);

    const lastViewKeyRef = useRef<string>('');
    const barCountRef = useRef<number>(0);
    const latestBarRef = useRef<{
      time: Time;
      open: number;
      high: number;
      low: number;
      close: number;
    } | null>(null);

    /**
     * 将最新一根 K 线 / 分时点精准定位至画布水平正中央 (左半屏历史 K 线 + 右半屏等宽未来推演留白)，并恢复纵轴对称居中缩放
     */
    const centerLatestBar = useCallback((totalBars?: number) => {
      const mainChart = mainChartRef.current;
      const subChart = subChartRef.current;
      const count = totalBars ?? barCountRef.current;
      if (!mainChart || !subChart || count <= 0) return;

      const lastIdx = count - 1;
      const halfSpan = Math.max(12, Math.min(35, Math.round(count * 0.3)));
      const centeredRange = {
        from: lastIdx - halfSpan,
        to: lastIdx + halfSpan,
      };

      mainChart.priceScale('right').applyOptions({
        autoScale: true,
        scaleMargins: { top: 0.2, bottom: 0.2 },
      });
      subChart.priceScale('right').applyOptions({
        autoScale: true,
        scaleMargins: { top: 0.16, bottom: 0.16 },
      });

      mainChart.timeScale().setVisibleLogicalRange(centeredRange);
      subChart.timeScale().setVisibleLogicalRange(centeredRange);
    }, []);

    const [markerMode, setMarkerMode] = useState<SignalMarkerMode>(() => {
      try {
        const saved = window.localStorage.getItem(MARKER_MODE_STORAGE_KEY);
        if (saved === 'SMART' || saved === 'GRADE_A' || saved === 'HIDDEN') {
          return saved;
        }
      } catch {
        // ignore
      }
      return 'SMART';
    });

    const cycleMarkerMode = () => {
      setMarkerMode((prev) => {
        const next: SignalMarkerMode =
          prev === 'SMART' ? 'GRADE_A' : prev === 'GRADE_A' ? 'HIDDEN' : 'SMART';
        try {
          window.localStorage.setItem(MARKER_MODE_STORAGE_KEY, next);
        } catch {
          // ignore
        }
        return next;
      });
    };

    // 初始化图表实例与尺寸监听（仅挂载执行一次）
    useEffect(() => {
      if (!mainContainerRef.current || !subContainerRef.current) return;

      const mainChart = createChart(mainContainerRef.current, {
        layout: {
          background: { type: ColorType.Solid, color: '#111826' },
          textColor: '#94a3b8',
        },
        localization: {
          locale: 'zh-CN',
          timeFormatter: formatBeijingChartTime,
        },
        grid: {
          vertLines: { color: 'rgba(148, 163, 184, 0.07)' },
          horzLines: { color: 'rgba(148, 163, 184, 0.07)' },
        },
        crosshair: { mode: CrosshairMode.Normal },
        rightPriceScale: {
          borderColor: 'rgba(148, 163, 184, 0.16)',
          autoScale: true,
          scaleMargins: { top: 0.2, bottom: 0.2 },
        },
        timeScale: {
          borderColor: 'rgba(148, 163, 184, 0.16)',
          timeVisible: true,
          secondsVisible: false,
        },
        width: mainContainerRef.current.clientWidth,
        height: 360,
      });

      const candleSeries = mainChart.addCandlestickSeries({
        upColor: '#f43f5e',
        downColor: '#10b981',
        borderUpColor: '#f43f5e',
        borderDownColor: '#10b981',
        wickUpColor: '#f43f5e',
        wickDownColor: '#10b981',
        priceFormat: {
          type: 'price',
          precision: 2,
          minMove: 0.01,
        },
      });

      const areaSeries = mainChart.addAreaSeries({
        lineColor: '#38bdf8',
        topColor: 'rgba(56, 189, 248, 0.28)',
        bottomColor: 'rgba(56, 189, 248, 0.01)',
        lineWidth: 2,
        priceFormat: {
          type: 'price',
          precision: 2,
          minMove: 0.01,
        },
      });

      const subChart = createChart(subContainerRef.current, {
        layout: {
          background: { type: ColorType.Solid, color: '#111826' },
          textColor: '#94a3b8',
        },
        localization: {
          locale: 'zh-CN',
          timeFormatter: formatBeijingChartTime,
        },
        grid: {
          vertLines: { color: 'rgba(148, 163, 184, 0.06)' },
          horzLines: { color: 'rgba(148, 163, 184, 0.06)' },
        },
        rightPriceScale: { borderColor: 'rgba(148, 163, 184, 0.16)' },
        timeScale: {
          borderColor: 'rgba(148, 163, 184, 0.16)',
          timeVisible: true,
          secondsVisible: false,
        },
        width: subContainerRef.current.clientWidth,
        height: 145,
      });

      const spotLine = subChart.addLineSeries({
        color: '#38bdf8',
        lineWidth: 2,
        title: '现货CVD',
      });
      const perpLine = subChart.addLineSeries({
        color: '#f59e0b',
        lineWidth: 2,
        title: '合约CVD',
      });

      let syncing = false;
      mainChart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
        if (syncing || !range) return;
        syncing = true;
        subChart.timeScale().setVisibleLogicalRange(range);
        syncing = false;
      });
      subChart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
        if (syncing || !range) return;
        syncing = true;
        mainChart.timeScale().setVisibleLogicalRange(range);
        syncing = false;
      });

      mainChartRef.current = mainChart;
      candleSeriesRef.current = candleSeries;
      areaSeriesRef.current = areaSeries;
      subChartRef.current = subChart;
      spotLineRef.current = spotLine;
      perpLineRef.current = perpLine;

      const ro = new ResizeObserver(() => {
        if (mainContainerRef.current) {
          mainChart.applyOptions({ width: mainContainerRef.current.clientWidth });
        }
        if (subContainerRef.current) {
          subChart.applyOptions({ width: subContainerRef.current.clientWidth });
        }
      });
      ro.observe(mainContainerRef.current);
      ro.observe(subContainerRef.current);

      return () => {
        ro.disconnect();
        mainChart.remove();
        subChart.remove();
      };
    }, []);

    // 更新 K 线 / 分时序列、价值区轨道线、信号打点与双 CVD（保持用户当前缩放平移视野）
    useEffect(() => {
      const mainChart = mainChartRef.current;
      const subChart = subChartRef.current;
      const candleSeries = candleSeriesRef.current;
      const areaSeries = areaSeriesRef.current;
      const spotLine = spotLineRef.current;
      const perpLine = perpLineRef.current;
      if (!mainChart || !subChart || !candleSeries || !areaSeries || !spotLine || !perpLine) {
        return;
      }

      const isDaily = chartMode === '1d';
      const isTimeArea = chartMode === 'time';
      const viewKey = `${symbol}:${chartMode}`;
      const isViewSwitched = lastViewKeyRef.current !== viewKey;
      const savedRange = !isViewSwitched
        ? mainChart.timeScale().getVisibleLogicalRange()
        : null;

      mainChart.timeScale().applyOptions({ timeVisible: !isDaily, secondsVisible: false });
      subChart.timeScale().applyOptions({ timeVisible: !isDaily, secondsVisible: false });

      if (klines.length > 0) {
        const refPx = klines[klines.length - 1].close;
        const isMicro = refPx > 0 && refPx < 0.01;
        const priceFormat = {
          type: 'price' as const,
          precision: isMicro ? 6 : 2,
          minMove: isMicro ? 0.000001 : 0.01,
        };
        candleSeries.applyOptions({ priceFormat, visible: !isTimeArea });
        areaSeries.applyOptions({ priceFormat, visible: isTimeArea });

        const mappedMap = new Map<
          string | number,
          { time: Time; rawSec: number; open: number; high: number; low: number; close: number }
        >();
        for (const k of klines) {
          const tKey = isDaily ? toBeijingDateStr(k.time) : k.time + BEIJING_OFFSET_SEC;
          mappedMap.set(tKey, {
            time: tKey as Time,
            rawSec: k.time,
            open: k.open,
            high: k.high,
            low: k.low,
            close: k.close,
          });
        }
        const cleanBars = Array.from(mappedMap.values());
        barCountRef.current = cleanBars.length;
        const lastB = cleanBars[cleanBars.length - 1];
        if (lastB) {
          if (livePrice && livePrice > 0) {
            lastB.close = livePrice;
            lastB.high = Math.max(lastB.high, livePrice);
            lastB.low = Math.min(lastB.low, livePrice);
          }
          latestBarRef.current = {
            time: lastB.time,
            open: lastB.open,
            high: lastB.high,
            low: lastB.low,
            close: lastB.close,
          };
        }

        if (isTimeArea) {
          candleSeries.setMarkers([]);
          candleSeries.setData([]);
          areaSeries.setData(cleanBars.map((b) => ({ time: b.time, value: b.close })));
        } else {
          areaSeries.setData([]);
          candleSeries.setData(
            cleanBars.map((b) => ({
              time: b.time,
              open: b.open,
              high: b.high,
              low: b.low,
              close: b.close,
            }))
          );

          if (markerMode === 'HIDDEN' || signals.length === 0 || cleanBars.length === 0) {
            candleSeries.setMarkers([]);
          } else {
            const barStepSec =
              cleanBars.length >= 2
                ? Math.max(60, cleanBars[1].rawSec - cleanBars[0].rawSec)
                : 300;
            const winStartSec = cleanBars[0].rawSec - barStepSec * 0.5;
            const winEndSec = cleanBars[cleanBars.length - 1].rawSec + barStepSec * 1.5;

            // 1. 仅保留真实落在当前 K 线可视时间跨度内的信号（杜绝超界历史信号全部堆积到首根 K 线）
            const candidates = signals
              .filter((sig) => {
                if (markerMode === 'GRADE_A' && sig.grade !== 'A') return false;
                const sec = Math.floor(sig.created_at / 1000);
                return sec >= winStartSec && sec <= winEndSec;
              })
              .sort((a, b) => a.created_at - b.created_at);

            // 2. 映射到最近 K 线索引并做波段拐点抽稀：同方向连续信号在 14 根 K 线内只保留最高分代表点
            interface KeptSignal {
              barIdx: number;
              time: Time;
              sig: TradingSignalItem;
            }
            const thinned: KeptSignal[] = [];
            const SAME_DIR_MIN_GAP = 14;
            const FLIP_DIR_MIN_GAP = 2;

            for (const sig of candidates) {
              const sigSec = Math.floor(sig.created_at / 1000);
              let bestIdx = cleanBars.length - 1;
              let minDiff = Infinity;
              for (let i = 0; i < cleanBars.length; i++) {
                const diff = Math.abs(cleanBars[i].rawSec - sigSec);
                if (diff < minDiff) {
                  minDiff = diff;
                  bestIdx = i;
                }
              }

              const prevKept = thinned[thinned.length - 1];
              if (!prevKept) {
                thinned.push({ barIdx: bestIdx, time: cleanBars[bestIdx].time, sig });
                continue;
              }

              const barGap = bestIdx - prevKept.barIdx;
              const sameDir = prevKept.sig.direction === sig.direction;

              if (sameDir && barGap < SAME_DIR_MIN_GAP) {
                // 同波段密集重复信号：仅在新信号等级更高或分数显著更优时替换前点
                if (
                  (sig.grade === 'A' && prevKept.sig.grade !== 'A') ||
                  sig.total_score >= prevKept.sig.total_score + 4
                ) {
                  thinned[thinned.length - 1] = {
                    barIdx: bestIdx,
                    time: cleanBars[bestIdx].time,
                    sig,
                  };
                }
              } else if (!sameDir && barGap < FLIP_DIR_MIN_GAP) {
                if (sig.total_score >= prevKept.sig.total_score) {
                  thinned[thinned.length - 1] = {
                    barIdx: bestIdx,
                    time: cleanBars[bestIdx].time,
                    sig,
                  };
                }
              } else {
                thinned.push({ barIdx: bestIdx, time: cleanBars[bestIdx].time, sig });
              }
            }

            // 最多展示最近 6 个关键拐点信号，采用极简短标签消除遮挡 K 线的长文本
            const recentKept = thinned.slice(-6);
            const finalMarkers: SeriesMarker<Time>[] = recentKept.map(({ time, sig }) => {
              const isLong = sig.direction === 'LONG';
              const shortText =
                sig.grade === 'A' ? (isLong ? '★A买' : '★A卖') : isLong ? '买' : '卖';
              return {
                time,
                position: isLong ? 'belowBar' : 'aboveBar',
                color: isLong ? '#f43f5e' : '#10b981',
                shape: isLong ? 'arrowUp' : 'arrowDown',
                size: 1,
                text: shortText,
              };
            });

            if (!isDaily) {
              finalMarkers.sort((a, b) => Number(a.time) - Number(b.time));
            } else {
              finalMarkers.sort((a, b) => String(a.time).localeCompare(String(b.time)));
            }
            candleSeries.setMarkers(finalMarkers);
          }
        }

        // 移除旧参考价格线并在当前激活图层绘制 VAH / POC / VAL
        if (priceLineHostRef.current) {
          for (const pl of priceLinesRef.current) {
            try {
              priceLineHostRef.current.removePriceLine(pl);
            } catch {
              // ignore
            }
          }
        }
        priceLinesRef.current = [];
        const activeHost = isTimeArea ? areaSeries : candleSeries;
        priceLineHostRef.current = activeHost;

        if (vahPrice > 0) {
          priceLinesRef.current.push(
            activeHost.createPriceLine({
              price: vahPrice,
              color: '#10b981',
              lineWidth: 1,
              lineStyle: LineStyle.Dashed,
              axisLabelVisible: true,
              title: 'VAH 阻力上轨',
            })
          );
        }
        if (pocPrice > 0) {
          priceLinesRef.current.push(
            activeHost.createPriceLine({
              price: pocPrice,
              color: '#38bdf8',
              lineWidth: 2,
              lineStyle: LineStyle.Dotted,
              axisLabelVisible: true,
              title: 'POC 筹码核心',
            })
          );
        }
        if (valPrice > 0) {
          priceLinesRef.current.push(
            activeHost.createPriceLine({
              price: valPrice,
              color: '#f43f5e',
              lineWidth: 1,
              lineStyle: LineStyle.Dashed,
              axisLabelVisible: true,
              title: 'VAL 支撑下轨',
            })
          );
        }
      }

      if (cvdSeries.length > 0) {
        const spotMap = new Map<string | number, { time: Time; value: number }>();
        const perpMap = new Map<string | number, { time: Time; value: number }>();
        for (const c of cvdSeries) {
          const tKey = isDaily ? toBeijingDateStr(c.time) : c.time + BEIJING_OFFSET_SEC;
          spotMap.set(tKey, { time: tKey as Time, value: c.spot_cvd });
          perpMap.set(tKey, { time: tKey as Time, value: c.futures_cvd });
        }
        spotLine.setData(Array.from(spotMap.values()));
        perpLine.setData(Array.from(perpMap.values()));
      }

      if (isViewSwitched && barCountRef.current > 0) {
        lastViewKeyRef.current = viewKey;
        centerLatestBar(barCountRef.current);
      } else if (savedRange) {
        mainChart.timeScale().setVisibleLogicalRange(savedRange);
        subChart.timeScale().setVisibleLogicalRange(savedRange);
      }
    }, [
      symbol,
      chartMode,
      markerMode,
      klines,
      cvdSeries,
      pocPrice,
      vahPrice,
      valPrice,
      signals,
      centerLatestBar,
    ]);

    // 实时 WebSocket 现价推送时，直接丝滑更新最右侧未收盘 K 线 / 分时点，无需重绘全图
    useEffect(() => {
      if (!livePrice || livePrice <= 0 || !latestBarRef.current) return;
      const cur = latestBarRef.current;
      cur.close = livePrice;
      cur.high = Math.max(cur.high, livePrice);
      cur.low = Math.min(cur.low, livePrice);

      try {
        if (chartMode === 'time') {
          areaSeriesRef.current?.update({ time: cur.time, value: cur.close });
        } else {
          candleSeriesRef.current?.update({
            time: cur.time,
            open: cur.open,
            high: cur.high,
            low: cur.low,
            close: cur.close,
          });
        }
      } catch {
        // ignore transient time ordering edge case during timeframe switch
      }
    }, [livePrice, chartMode]);

    const handleResetZoom = () => {
      centerLatestBar();
    };

    const diagTags = cvdSummaryText ? cvdSummaryText.split('；').filter(Boolean) : [];
    const currentModeLabel =
      CHART_TIMEFRAME_ITEMS.find((i) => i.key === chartMode)?.label || chartMode;

    return (
      <div className={Styles['charts-panel-root']}>
        <div className={Styles['chart-header']}>
          <div className={Styles['left-head-group']}>
            <InfoTooltip
              termKey="POC_VALUE_AREA"
              label={
                <strong>
                  {symbol} · {currentModeLabel} (UTC+8)
                </strong>
              }
            />
            <div className={Styles['tf-bar']} role="tablist" aria-label="K线周期切换">
              {CHART_TIMEFRAME_ITEMS.map((tf) => (
                <button
                  key={tf.key}
                  type="button"
                  className={`${Styles['tf-btn']} ${chartMode === tf.key ? Styles['tf-btn-active'] : ''}`}
                  onClick={() => onChartModeChange(tf.key)}
                >
                  {tf.label}
                </button>
              ))}
            </div>
          </div>

          <div className={Styles['legend-row']}>
            <span className={Styles['dot-vah']}>VAH ${formatCryptoPrice(vahPrice)}</span>
            <span className={Styles['dot-poc']}>POC ${formatCryptoPrice(pocPrice)}</span>
            <span className={Styles['dot-val']}>VAL ${formatCryptoPrice(valPrice)}</span>
            <button
              type="button"
              className={`${Styles['marker-toggle-btn']} ${
                markerMode === 'HIDDEN' ? Styles['marker-toggle-muted'] : ''
              }`}
              title="点击切换 K 线买卖点显示模式（精选拐点 / 仅A级 / 隐藏）"
              onClick={cycleMarkerMode}
            >
              {markerMode === 'SMART'
                ? '🎯 买卖点:精选'
                : markerMode === 'GRADE_A'
                  ? '⭐ 买卖点:仅A级'
                  : '🙈 买卖点:隐藏'}
            </button>
            <button
              type="button"
              className={Styles['fit-btn']}
              title="重置缩放并将最新 K 线居中显示"
              onClick={handleResetZoom}
            >
              ⟳ 自适应
            </button>
          </div>
        </div>

        <div ref={mainContainerRef} className={Styles['kline-canvas']} />

        <div className={Styles['sub-header']}>
          <InfoTooltip
            termKey="DUAL_CVD_DIVERGENCE"
            label={<strong>现货 vs 合约双 CVD 背离副图 ({currentModeLabel})</strong>}
          />
          <div className={Styles['cvd-legend']}>
            <span className={Styles['spot-tag']}>━ 现货 CVD</span>
            <span className={Styles['perp-tag']}>━ 合约 CVD</span>
          </div>
        </div>

        <div ref={subContainerRef} className={Styles['cvd-canvas']} />

        {diagTags.length > 0 && (
          <div className={Styles['diag-tags-row']}>
            {diagTags.map((tag, i) => (
              <span key={i} className={Styles['diag-pill']}>
                {tag}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  }
);
