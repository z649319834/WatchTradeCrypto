/**
 * TradingView Lightweight Charts K 线与双 CVD 背离联动双图组件
 * 采用指令式实例更新脱离 React Virtual DOM，主副图时间轴缩放平移同步，
 * 自动绘制 VAH（上轨压制）、POC（筹码核心）、VAL（下轨护盘）水平价格线与 A/B 级信号打点。
 */
import React, { useEffect, useRef } from 'react';
import {
  ColorType,
  CrosshairMode,
  LineStyle,
  createChart,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type SeriesMarker,
  type Time,
} from 'lightweight-charts';
import type { DualCvdPoint, KlineChartPoint, TradingSignalItem } from '../../../types/market';
import { formatCryptoPrice } from '../../../utils/formatters';
import { InfoTooltip } from '../../common/InfoTooltip/InfoTooltip';
import Styles from './KlineSignalChart.module.less';

interface KlineSignalChartProps {
  symbol: string;
  intervalLabel: string;
  klines: KlineChartPoint[];
  cvdSeries: DualCvdPoint[];
  cvdSummaryText: string;
  pocPrice: number;
  vahPrice: number;
  valPrice: number;
  signals: TradingSignalItem[];
}

/** TradingView Lightweight Charts 默认按 UTC+0 渲染秒级时间戳，偏移 +8 小时严格对齐北京时间 (UTC+8) 刻度与日界线 */
const BEIJING_OFFSET_SEC = 8 * 3600;

function formatBeijingChartTime(bjShiftedSec: number): string {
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
    intervalLabel,
    klines,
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
    const priceLinesRef = useRef<IPriceLine[]>([]);

    const subChartRef = useRef<IChartApi | null>(null);
    const spotLineRef = useRef<ISeriesApi<'Line'> | null>(null);
    const perpLineRef = useRef<ISeriesApi<'Line'> | null>(null);

    // 初始化图表实例与尺寸监听（仅挂载执行一次，彻底销毁清理副作用）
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
        rightPriceScale: { borderColor: 'rgba(148, 163, 184, 0.16)' },
        timeScale: { borderColor: 'rgba(148, 163, 184, 0.16)', timeVisible: true },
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
        timeScale: { borderColor: 'rgba(148, 163, 184, 0.16)', timeVisible: true },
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

      // 主副图逻辑索引范围同步联动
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

    // 指令式更新 K 线、价值区价格线、信号箭头与双 CVD 序列
    useEffect(() => {
      const candleSeries = candleSeriesRef.current;
      const spotLine = spotLineRef.current;
      const perpLine = perpLineRef.current;
      if (!candleSeries || !spotLine || !perpLine) return;

      if (klines.length > 0) {
        const refPx = klines[klines.length - 1].close;
        const isMicro = refPx > 0 && refPx < 0.01;
        candleSeries.applyOptions({
          priceFormat: {
            type: 'price',
            precision: isMicro ? 6 : 2,
            minMove: isMicro ? 0.000001 : 0.01,
          },
        });

        const formatted = klines.map((k) => ({
          time: (k.time + BEIJING_OFFSET_SEC) as Time,
          open: k.open,
          high: k.high,
          low: k.low,
          close: k.close,
        }));
        candleSeries.setData(formatted);

        // 清理旧水平参考线并重绘最新 VAH / POC / VAL
        for (const pl of priceLinesRef.current) {
          candleSeries.removePriceLine(pl);
        }
        priceLinesRef.current = [];

        if (vahPrice > 0) {
          priceLinesRef.current.push(
            candleSeries.createPriceLine({
              price: vahPrice,
              color: '#10b981',
              lineWidth: 1,
              lineStyle: LineStyle.Dashed,
              axisLabelVisible: true,
              title: 'VAH 空头压制上轨',
            })
          );
        }
        if (pocPrice > 0) {
          priceLinesRef.current.push(
            candleSeries.createPriceLine({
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
            candleSeries.createPriceLine({
              price: valPrice,
              color: '#f43f5e',
              lineWidth: 1,
              lineStyle: LineStyle.Dashed,
              axisLabelVisible: true,
              title: 'VAL 多头护盘下轨',
            })
          );
        }

        // 将买卖信号时间戳同步偏移至北京时间并吸附至最近 K 线打点
        const kTimes = klines.map((k) => k.time + BEIJING_OFFSET_SEC);
        const markers: SeriesMarker<Time>[] = signals
          .map((sig) => {
            const sigSec = Math.floor(sig.created_at / 1000) + BEIJING_OFFSET_SEC;
            let nearest = kTimes[kTimes.length - 1];
            let minDiff = Infinity;
            for (const kt of kTimes) {
              const diff = Math.abs(kt - sigSec);
              if (diff < minDiff) {
                minDiff = diff;
                nearest = kt;
              }
            }
            const isLong = sig.direction === 'LONG';
            return {
              time: nearest as Time,
              position: isLong ? 'belowBar' : 'aboveBar',
              color: isLong ? '#f43f5e' : '#10b981',
              shape: isLong ? 'arrowUp' : 'arrowDown',
              text: `${sig.grade === 'A' ? '⭐A' : 'B'}${isLong ? '买' : '卖'} @${formatCryptoPrice(sig.trigger_price)}`,
            } as SeriesMarker<Time>;
          })
          .sort((a, b) => Number(a.time) - Number(b.time));
        candleSeries.setMarkers(markers);
      }

      if (cvdSeries.length > 0) {
        spotLine.setData(
          cvdSeries.map((c) => ({ time: (c.time + BEIJING_OFFSET_SEC) as Time, value: c.spot_cvd }))
        );
        perpLine.setData(
          cvdSeries.map((c) => ({
            time: (c.time + BEIJING_OFFSET_SEC) as Time,
            value: c.futures_cvd,
          }))
        );
      }
    }, [klines, cvdSeries, pocPrice, vahPrice, valPrice, signals]);

    const handleResetZoom = () => {
      mainChartRef.current?.timeScale().fitContent();
      subChartRef.current?.timeScale().fitContent();
    };

    const diagTags = cvdSummaryText
      ? cvdSummaryText.split('；').filter(Boolean)
      : [];

    return (
      <div className={Styles['charts-panel-root']}>
        <div className={Styles['chart-header']}>
          <InfoTooltip
            termKey="POC_VALUE_AREA"
            label={
              <strong>
                {symbol} · {intervalLabel} (UTC+8)
              </strong>
            }
          />
          <div className={Styles['legend-row']}>
            <span className={Styles['dot-vah']}>VAH ${formatCryptoPrice(vahPrice)}</span>
            <span className={Styles['dot-poc']}>POC ${formatCryptoPrice(pocPrice)}</span>
            <span className={Styles['dot-val']}>VAL ${formatCryptoPrice(valPrice)}</span>
            <button type="button" className={Styles['fit-btn']} onClick={handleResetZoom}>
              ⟳ 自适应视野
            </button>
          </div>
        </div>

        <div ref={mainContainerRef} className={Styles['kline-canvas']} />

        <div className={Styles['sub-header']}>
          <InfoTooltip termKey="DUAL_CVD_DIVERGENCE" label={<strong>现货 vs 合约双 CVD 背离副图</strong>} />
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
