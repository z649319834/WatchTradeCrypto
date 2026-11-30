/**
 * TradingView Lightweight Charts 分时 / 多周期 K 线与双 CVD 背离联动双图组件
 * 防抖动稳定性架构：
 * 1. 仅在切换币种或周期时执行全量 setData + 最新 K 线居中；后台轮询与实时 Tick 一律走增量 update()，拖拽/缩放/十字星悬停全程零跳动；
 * 2. 主副图右侧价格刻度统一锁定 minimumWidth: 78px，配合 CVD 紧凑金额格式化，彻底消除纵轴数字位数变化导致的画布横向伸缩抖动；
 * 3. VAH / POC / VAL 轨道线采用原地 applyOptions 更新，买卖点标记按指纹比对变更才刷新，杜绝周期性闪烁。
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
import { formatCryptoPrice, formatUsdCompact } from '../../../utils/formatters';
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

interface NormalizedBar {
  key: string | number;
  time: Time;
  rawSec: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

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

function isTimeAfterOrEqual(a: Time, b: Time): boolean {
  if (typeof a === 'number' && typeof b === 'number') {
    return a >= b;
  }
  return String(a) >= String(b);
}

function cleanBarsCountGuard(rawLen: number): boolean {
  return rawLen > 1;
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

    const subChartRef = useRef<IChartApi | null>(null);
    const spotLineRef = useRef<ISeriesApi<'Line'> | null>(null);
    const perpLineRef = useRef<ISeriesApi<'Line'> | null>(null);

    const priceLineHostRef = useRef<ISeriesApi<'Candlestick'> | ISeriesApi<'Area'> | null>(null);
    const vahLineRef = useRef<IPriceLine | null>(null);
    const pocLineRef = useRef<IPriceLine | null>(null);
    const valLineRef = useRef<IPriceLine | null>(null);

    const initializedChartRef = useRef<IChartApi | null>(null);
    const initializedViewKeyRef = useRef<string>('');
    const barCountRef = useRef<number>(0);
    const lastSeriesEndTimeRef = useRef<Time | null>(null);
    const lastCvdEndTimeRef = useRef<Time | null>(null);
    const lastMarkerSignatureRef = useRef<string>('');
    const latestBarRef = useRef<{
      time: Time;
      open: number;
      high: number;
      low: number;
      close: number;
    } | null>(null);
    const livePriceRef = useRef<number | undefined>(livePrice);
    livePriceRef.current = livePrice;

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

    // 初始化图表实例（仅挂载一次，锁定主副图纵轴固定最小宽度，杜绝刻度宽度变化引发横向抖动）
    useEffect(() => {
      if (!mainContainerRef.current || !subContainerRef.current) return;

      let prevMainW = Math.floor(mainContainerRef.current.clientWidth);
      let prevSubW = Math.floor(subContainerRef.current.clientWidth);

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
          minimumWidth: 80,
          autoScale: true,
          scaleMargins: { top: 0.2, bottom: 0.2 },
        },
        timeScale: {
          borderColor: 'rgba(148, 163, 184, 0.16)',
          timeVisible: true,
          secondsVisible: false,
          shiftVisibleRangeOnNewBar: false,
        },
        width: prevMainW,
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

      const cvdPriceFormat = {
        type: 'custom' as const,
        minMove: 1,
        formatter: (val: number) => formatUsdCompact(val, true),
      };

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
        rightPriceScale: {
          borderColor: 'rgba(148, 163, 184, 0.16)',
          minimumWidth: 80,
          autoScale: true,
          scaleMargins: { top: 0.16, bottom: 0.16 },
        },
        timeScale: {
          borderColor: 'rgba(148, 163, 184, 0.16)',
          timeVisible: true,
          secondsVisible: false,
          shiftVisibleRangeOnNewBar: false,
        },
        width: prevSubW,
        height: 145,
      });

      const spotLine = subChart.addLineSeries({
        color: '#38bdf8',
        lineWidth: 2,
        lastValueVisible: false,
        priceLineVisible: false,
        priceFormat: cvdPriceFormat,
      });
      const perpLine = subChart.addLineSeries({
        color: '#f59e0b',
        lineWidth: 2,
        lastValueVisible: false,
        priceLineVisible: false,
        priceFormat: cvdPriceFormat,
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
          const nextW = Math.floor(mainContainerRef.current.clientWidth);
          if (nextW > 0 && Math.abs(nextW - prevMainW) >= 1) {
            prevMainW = nextW;
            mainChart.applyOptions({ width: nextW });
          }
        }
        if (subContainerRef.current) {
          const nextSubW = Math.floor(subContainerRef.current.clientWidth);
          if (nextSubW > 0 && Math.abs(nextSubW - prevSubW) >= 1) {
            prevSubW = nextSubW;
            subChart.applyOptions({ width: nextSubW });
          }
        }
      });
      ro.observe(mainContainerRef.current);
      ro.observe(subContainerRef.current);

      return () => {
        ro.disconnect();
        mainChart.remove();
        subChart.remove();
        mainChartRef.current = null;
        candleSeriesRef.current = null;
        areaSeriesRef.current = null;
        subChartRef.current = null;
        spotLineRef.current = null;
        perpLineRef.current = null;
        initializedChartRef.current = null;
        initializedViewKeyRef.current = '';
        barCountRef.current = 0;
        lastSeriesEndTimeRef.current = null;
        lastCvdEndTimeRef.current = null;
        lastMarkerSignatureRef.current = '';
        priceLineHostRef.current = null;
        vahLineRef.current = null;
        pocLineRef.current = null;
        valLineRef.current = null;
      };
    }, []);

    // K 线与双 CVD 数据同步：首次/切换视图走全量 setData + 居中，同视图轮询仅走增量 update() 零抖动
    useEffect(() => {
      const mainChart = mainChartRef.current;
      const subChart = subChartRef.current;
      const candleSeries = candleSeriesRef.current;
      const areaSeries = areaSeriesRef.current;
      const spotLine = spotLineRef.current;
      const perpLine = perpLineRef.current;
      if (
        !mainChart ||
        !subChart ||
        !candleSeries ||
        !areaSeries ||
        !spotLine ||
        !perpLine ||
        klines.length === 0
      ) {
        return;
      }

      const isDaily = chartMode === '1d';
      const isTimeArea = chartMode === 'time';
      const viewKey = `${symbol}:${chartMode}`;
      const activeSeries = isTimeArea ? areaSeries : candleSeries;
      const existingDataLen = activeSeries.data().length;
      const needFullReset =
        initializedChartRef.current !== mainChart ||
        initializedViewKeyRef.current !== viewKey ||
        (cleanBarsCountGuard(klines.length) && existingDataLen <= 1);

      const mappedMap = new Map<string | number, NormalizedBar>();
      for (const k of klines) {
        const tKey = isDaily ? toBeijingDateStr(k.time) : k.time + BEIJING_OFFSET_SEC;
        mappedMap.set(tKey, {
          key: tKey,
          time: tKey as Time,
          rawSec: k.time,
          open: k.open,
          high: k.high,
          low: k.low,
          close: k.close,
        });
      }
      const cleanBars = Array.from(mappedMap.values());
      if (cleanBars.length === 0) return;

      const lastB = cleanBars[cleanBars.length - 1];
      const curLivePx = livePriceRef.current;
      // 保留同一根实时未收盘 K 线在盘中曾触及的最高/最低极值，防止轮询与实时 Tick 来回拉扯影线
      if (!needFullReset && latestBarRef.current && latestBarRef.current.time === lastB.time) {
        lastB.high = Math.max(lastB.high, latestBarRef.current.high);
        lastB.low = Math.min(lastB.low, latestBarRef.current.low);
      }
      if (curLivePx && curLivePx > 0) {
        lastB.close = curLivePx;
        lastB.high = Math.max(lastB.high, curLivePx);
        lastB.low = Math.min(lastB.low, curLivePx);
      }
      latestBarRef.current = {
        time: lastB.time,
        open: lastB.open,
        high: lastB.high,
        low: lastB.low,
        close: lastB.close,
      };

      const spotMap = new Map<string | number, { time: Time; value: number }>();
      const perpMap = new Map<string | number, { time: Time; value: number }>();
      for (const c of cvdSeries) {
        const tKey = isDaily ? toBeijingDateStr(c.time) : c.time + BEIJING_OFFSET_SEC;
        spotMap.set(tKey, { time: tKey as Time, value: c.spot_cvd });
        perpMap.set(tKey, { time: tKey as Time, value: c.futures_cvd });
      }
      const spotPoints = Array.from(spotMap.values());
      const perpPoints = Array.from(perpMap.values());

      if (needFullReset) {
        mainChart.timeScale().applyOptions({ timeVisible: !isDaily, secondsVisible: false });
        subChart.timeScale().applyOptions({ timeVisible: !isDaily, secondsVisible: false });

        const refPx = lastB.close;
        const isMicro = refPx > 0 && refPx < 0.01;
        const priceFormat = {
          type: 'price' as const,
          precision: isMicro ? 6 : 2,
          minMove: isMicro ? 0.000001 : 0.01,
        };
        candleSeries.applyOptions({ priceFormat, visible: !isTimeArea });
        areaSeries.applyOptions({ priceFormat, visible: isTimeArea });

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
        }

        spotLine.setData(spotPoints);
        perpLine.setData(perpPoints);

        barCountRef.current = cleanBars.length;
        lastSeriesEndTimeRef.current = lastB.time;
        lastCvdEndTimeRef.current =
          spotPoints.length > 0 ? spotPoints[spotPoints.length - 1].time : null;
        lastMarkerSignatureRef.current = '';
        initializedChartRef.current = mainChart;
        initializedViewKeyRef.current = viewKey;
        centerLatestBar(cleanBars.length);
      } else {
        // 同视图轮询：仅对 >= 当前末尾时间的 K 线执行增量 update()（新分钟跨越时先闭合上一根再追加新一根，平时仅更新最后一根），全程零异常零抖动！
        const prevEndTime = lastSeriesEndTimeRef.current;
        for (const tb of cleanBars.slice(-2)) {
          if (!prevEndTime || isTimeAfterOrEqual(tb.time, prevEndTime)) {
            try {
              if (isTimeArea) {
                areaSeries.update({ time: tb.time, value: tb.close });
              } else {
                candleSeries.update({
                  time: tb.time,
                  open: tb.open,
                  high: tb.high,
                  low: tb.low,
                  close: tb.close,
                });
              }
            } catch {
              // ignore
            }
          }
        }
        if (prevEndTime && lastB.time !== prevEndTime && isTimeAfterOrEqual(lastB.time, prevEndTime)) {
          barCountRef.current += 1;
        }
        lastSeriesEndTimeRef.current = lastB.time;

        const prevCvdEnd = lastCvdEndTimeRef.current;
        for (const sp of spotPoints.slice(-2)) {
          if (!prevCvdEnd || isTimeAfterOrEqual(sp.time, prevCvdEnd)) {
            try {
              spotLine.update(sp);
            } catch {
              // ignore
            }
          }
        }
        for (const pp of perpPoints.slice(-2)) {
          if (!prevCvdEnd || isTimeAfterOrEqual(pp.time, prevCvdEnd)) {
            try {
              perpLine.update(pp);
            } catch {
              // ignore
            }
          }
        }
        if (spotPoints.length > 0) {
          lastCvdEndTimeRef.current = spotPoints[spotPoints.length - 1].time;
        }
      }

      // 买卖点标记指纹比对：仅在标记真正变化时才调用 setMarkers，防止每 5 秒重绘箭头闪烁
      if (isTimeArea || markerMode === 'HIDDEN' || signals.length === 0) {
        if (lastMarkerSignatureRef.current !== 'EMPTY') {
          candleSeries.setMarkers([]);
          lastMarkerSignatureRef.current = 'EMPTY';
        }
      } else {
        const barStepSec =
          cleanBars.length >= 2
            ? Math.max(60, cleanBars[1].rawSec - cleanBars[0].rawSec)
            : 300;
        const winStartSec = cleanBars[0].rawSec - barStepSec * 0.5;
        const winEndSec = cleanBars[cleanBars.length - 1].rawSec + barStepSec * 1.5;

        const candidates = signals
          .filter((sig) => {
            if (markerMode === 'GRADE_A' && sig.grade !== 'A') return false;
            const sec = Math.floor(sig.created_at / 1000);
            return sec >= winStartSec && sec <= winEndSec;
          })
          .sort((a, b) => a.created_at - b.created_at);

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

        const nextSig = JSON.stringify(finalMarkers);
        if (nextSig !== lastMarkerSignatureRef.current) {
          candleSeries.setMarkers(finalMarkers);
          lastMarkerSignatureRef.current = nextSig;
        }
      }
    }, [symbol, chartMode, markerMode, klines, cvdSeries, signals, centerLatestBar]);

    // 独立原地更新 VAH / POC / VAL 水平参考线（不销毁重建，仅当图层切换或价格变动时更新）
    useEffect(() => {
      const candleSeries = candleSeriesRef.current;
      const areaSeries = areaSeriesRef.current;
      if (!candleSeries || !areaSeries) return;

      const activeHost = chartMode === 'time' ? areaSeries : candleSeries;
      if (priceLineHostRef.current !== activeHost) {
        if (priceLineHostRef.current) {
          for (const ref of [vahLineRef, pocLineRef, valLineRef]) {
            if (ref.current) {
              try {
                priceLineHostRef.current.removePriceLine(ref.current);
              } catch {
                // ignore
              }
              ref.current = null;
            }
          }
        }
        priceLineHostRef.current = activeHost;
      }

      if (vahPrice > 0) {
        if (!vahLineRef.current) {
          vahLineRef.current = activeHost.createPriceLine({
            price: vahPrice,
            color: '#10b981',
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            title: 'VAH 阻力上轨',
          });
        } else {
          vahLineRef.current.applyOptions({ price: vahPrice });
        }
      }

      if (pocPrice > 0) {
        if (!pocLineRef.current) {
          pocLineRef.current = activeHost.createPriceLine({
            price: pocPrice,
            color: '#38bdf8',
            lineWidth: 2,
            lineStyle: LineStyle.Dotted,
            axisLabelVisible: true,
            title: 'POC 筹码核心',
          });
        } else {
          pocLineRef.current.applyOptions({ price: pocPrice });
        }
      }

      if (valPrice > 0) {
        if (!valLineRef.current) {
          valLineRef.current = activeHost.createPriceLine({
            price: valPrice,
            color: '#f43f5e',
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            title: 'VAL 支撑下轨',
          });
        } else {
          valLineRef.current.applyOptions({ price: valPrice });
        }
      }
    }, [chartMode, vahPrice, pocPrice, valPrice]);

    // 实时 WebSocket 现价推送时，直接增量平滑更新最右侧未收盘 K 线 / 分时点
    useEffect(() => {
      if (!livePrice || livePrice <= 0 || !latestBarRef.current) return;
      const cur = latestBarRef.current;
      if (Math.abs(cur.close - livePrice) < 1e-9) return;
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

        <div className={Styles['diag-tags-row']}>
          {diagTags.map((tag, i) => (
            <span key={i} className={Styles['diag-pill']} title={tag}>
              {tag}
            </span>
          ))}
        </div>
      </div>
    );
  }
);
