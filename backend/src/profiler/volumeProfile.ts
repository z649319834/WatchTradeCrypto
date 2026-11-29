/**
 * 分价位多空合约筹码分布与拍卖市场理论 70% 价值区 (POC / VAH / VAL) 计算引擎
 */
import { configManager } from '../config/configManager.js';
import type {
  AggregatedPriceBucket,
  OrderbookWallState,
  PositionProfileData,
  PriceProfileLevel,
} from '../types/domain.js';
import { computeAdaptiveBinSize, snapToBin } from './priceBinner.js';

function roundNum(val: number, decimals: number): number {
  return Number(val.toFixed(decimals));
}

export function buildPositionProfile(
  rawBuckets: AggregatedPriceBucket[],
  currentPrice: number,
  activeWalls: OrderbookWallState[],
  targetBins = 50,
  customBinSize?: number
): PositionProfileData {
  const vaPct = Number(configManager.getConfig().microstructure.value_area_pct || 0.7);

  if (!rawBuckets.length || currentPrice <= 0) {
    const fallbackBin =
      customBinSize && Number.isFinite(customBinSize) && customBinSize > 0
        ? customBinSize
        : computeAdaptiveBinSize(Math.max(currentPrice, 100), 0, targetBins);
    return {
      bin_size: fallbackBin,
      poc_price: currentPrice,
      vah_price: roundNum(currentPrice * 1.015, 6),
      val_price: roundNum(currentPrice * 0.985, 6),
      dominant_long_zone: roundNum(currentPrice * 0.985, 6),
      dominant_short_zone: roundNum(currentPrice * 1.015, 6),
      levels: [],
      quadrant_summary: {
        long_open_usd: 0,
        short_open_usd: 0,
        long_close_usd: 0,
        short_close_usd: 0,
        long_open_pct: 25,
        short_open_pct: 25,
        long_close_pct: 25,
        short_close_pct: 25,
      },
    };
  }

  const validPrices = rawBuckets.map((b) => Number(b.price_bin)).filter((p) => p > 0);
  const minP = validPrices.length ? Math.min(...validPrices) : currentPrice * 0.96;
  const maxP = validPrices.length ? Math.max(...validPrices) : currentPrice * 1.04;
  const span = Math.max(maxP - minP, currentPrice * 0.015);

  let binSize: number;
  if (customBinSize && Number.isFinite(customBinSize) && customBinSize > 0) {
    // 安全边界保护：限制最大分档行数不超过 ~240 档，防止用户输入过小步长导致前端渲染卡顿
    const minSafeBin = Math.max(span / 240, currentPrice * 0.00005);
    const maxSafeBin = Math.max(span, currentPrice * 0.15);
    const clamped = Math.min(maxSafeBin, Math.max(minSafeBin, customBinSize));
    binSize = clamped < 1 ? Number(clamped.toFixed(6)) : Number(clamped.toFixed(2));
  } else {
    binSize = computeAdaptiveBinSize(currentPrice, span, targetBins);
  }

  interface BucketCell {
    long_open_usd: number;
    short_open_usd: number;
    long_close_usd: number;
    short_close_usd: number;
    spot_buy_usd: number;
    spot_sell_usd: number;
    liq_long_usd: number;
    liq_short_usd: number;
  }

  const merged = new Map<number, BucketCell>();
  let totLongOpen = 0;
  let totShortOpen = 0;
  let totLongClose = 0;
  let totShortClose = 0;

  for (const row of rawBuckets) {
    const p = snapToBin(Number(row.price_bin), binSize);
    let cell = merged.get(p);
    if (!cell) {
      cell = {
        long_open_usd: 0,
        short_open_usd: 0,
        long_close_usd: 0,
        short_close_usd: 0,
        spot_buy_usd: 0,
        spot_sell_usd: 0,
        liq_long_usd: 0,
        liq_short_usd: 0,
      };
      merged.set(p, cell);
    }

    const lo = Number(row.long_open_usd || 0);
    const so = Number(row.short_open_usd || 0);
    const lc = Number(row.long_close_usd || 0);
    const sc = Number(row.short_close_usd || 0);

    cell.long_open_usd += lo;
    cell.short_open_usd += so;
    cell.long_close_usd += lc;
    cell.short_close_usd += sc;
    cell.spot_buy_usd += Number(row.spot_buy_usd || 0);
    cell.spot_sell_usd += Number(row.spot_sell_usd || 0);
    cell.liq_long_usd += Number(row.liq_long_usd || 0);
    cell.liq_short_usd += Number(row.liq_short_usd || 0);

    totLongOpen += lo;
    totShortOpen += so;
    totLongClose += lc;
    totShortClose += sc;
  }

  const sortedPrices = Array.from(merged.keys()).sort((a, b) => a - b);
  const rowTotals = sortedPrices.map((p) => {
    const c = merged.get(p)!;
    return c.long_open_usd + c.short_open_usd + c.long_close_usd + c.short_close_usd;
  });
  const grandTotal = rowTotals.reduce((acc, v) => acc + v, 0);

  let pocIdx = 0;
  if (grandTotal > 0 && rowTotals.length > 0) {
    let bestVol = -1;
    for (let i = 0; i < rowTotals.length; i++) {
      if (rowTotals[i] > bestVol) {
        bestVol = rowTotals[i];
        pocIdx = i;
      }
    }
  }
  const pocPrice = sortedPrices.length ? sortedPrices[pocIdx] : currentPrice;

  // 双指针成对扩展计算 70% 价值区 (VAL ~ VAH)
  const targetVol = grandTotal * vaPct;
  let accVol = rowTotals.length ? rowTotals[pocIdx] : 0;
  let lowIdx = pocIdx;
  let highIdx = pocIdx;
  const nRows = sortedPrices.length;

  while (accVol < targetVol && (lowIdx > 0 || highIdx < nRows - 1)) {
    let upVol = 0;
    let upStep = 0;
    if (highIdx < nRows - 1) {
      upVol += rowTotals[highIdx + 1];
      upStep = 1;
      if (highIdx + 2 < nRows) {
        upVol += rowTotals[highIdx + 2];
        upStep = 2;
      }
    }

    let downVol = 0;
    let downStep = 0;
    if (lowIdx > 0) {
      downVol += rowTotals[lowIdx - 1];
      downStep = 1;
      if (lowIdx - 2 >= 0) {
        downVol += rowTotals[lowIdx - 2];
        downStep = 2;
      }
    }

    if (upStep > 0 && (upVol >= downVol || downStep === 0)) {
      for (let s = 1; s <= upStep; s++) {
        accVol += rowTotals[highIdx + s];
      }
      highIdx += upStep;
    } else if (downStep > 0) {
      for (let s = 1; s <= downStep; s++) {
        accVol += rowTotals[lowIdx - s];
      }
      lowIdx -= downStep;
    } else {
      break;
    }
  }

  const valPrice = sortedPrices.length ? sortedPrices[lowIdx] : roundNum(currentPrice * 0.985, 6);
  const vahPrice = sortedPrices.length ? sortedPrices[highIdx] : roundNum(currentPrice * 1.015, 6);

  const wallByBin = new Map<number, OrderbookWallState>();
  for (const w of activeWalls) {
    if (w.status === 'CONFIRMED_WALL' || w.status === 'ICEBERG') {
      const wb = snapToBin(Number(w.price_level), binSize);
      const prev = wallByBin.get(wb);
      if (!prev || Number(w.visible_usd) > Number(prev.visible_usd)) {
        wallByBin.set(wb, w);
      }
    }
  }

  let maxSideUsd = 1.0;
  for (const p of sortedPrices) {
    const c = merged.get(p)!;
    const m = Math.max(c.long_open_usd + 0.35 * c.spot_buy_usd, c.short_open_usd + 0.35 * c.spot_sell_usd);
    if (m > maxSideUsd) maxSideUsd = m;
  }
  const avgRowVol = nRows > 0 ? grandTotal / nRows : 1.0;

  const levels: PriceProfileLevel[] = [];
  let bestBelowLongPrice = valPrice;
  let bestBelowLongNet = -1e18;
  let bestAboveShortPrice = vahPrice;
  let bestAboveShortNet = -1e18;

  for (let idx = 0; idx < sortedPrices.length; idx++) {
    const p = sortedPrices[idx];
    const c = merged.get(p)!;
    const longUsd = c.long_open_usd + 0.35 * c.spot_buy_usd;
    const shortUsd = c.short_open_usd + 0.35 * c.spot_sell_usd;
    const netUsd = longUsd - shortUsd;
    const rowSum = Math.max(1.0, longUsd + shortUsd);

    if (p <= currentPrice * 1.002 && netUsd > bestBelowLongNet && longUsd > avgRowVol * 0.35) {
      bestBelowLongNet = netUsd;
      bestBelowLongPrice = p;
    }
    if (p >= currentPrice * 0.998 && -netUsd > bestAboveShortNet && shortUsd > avgRowVol * 0.35) {
      bestAboveShortNet = -netUsd;
      bestAboveShortPrice = p;
    }

    let nodeTag: PriceProfileLevel['node_type'] = 'NORMAL';
    if (idx === pocIdx) {
      nodeTag = 'POC';
    } else if (rowTotals[idx] >= avgRowVol * 1.65) {
      nodeTag = 'HVN';
    } else if (rowTotals[idx] <= avgRowVol * 0.35) {
      nodeTag = 'LVN';
    }

    levels.push({
      price: p,
      long_usd: roundNum(longUsd, 2),
      short_usd: roundNum(shortUsd, 2),
      net_usd: roundNum(netUsd, 2),
      long_pct: roundNum((longUsd / rowSum) * 100, 1),
      short_pct: roundNum((shortUsd / rowSum) * 100, 1),
      long_bar_ratio: roundNum(Math.min(1, longUsd / Math.max(1, maxSideUsd)), 4),
      short_bar_ratio: roundNum(Math.min(1, shortUsd / Math.max(1, maxSideUsd)), 4),
      in_value_area: idx >= lowIdx && idx <= highIdx,
      node_type: nodeTag,
      wall: wallByBin.get(p) ?? null,
    });
  }

  const quadSum = Math.max(1.0, totLongOpen + totShortOpen + totLongClose + totShortClose);
  return {
    bin_size: binSize,
    poc_price: pocPrice,
    vah_price: vahPrice,
    val_price: valPrice,
    dominant_long_zone: bestBelowLongPrice,
    dominant_short_zone: bestAboveShortPrice,
    levels,
    quadrant_summary: {
      long_open_usd: roundNum(totLongOpen, 2),
      short_open_usd: roundNum(totShortOpen, 2),
      long_close_usd: roundNum(totLongClose, 2),
      short_close_usd: roundNum(totShortClose, 2),
      long_open_pct: roundNum((totLongOpen / quadSum) * 100, 1),
      short_open_pct: roundNum((totShortOpen / quadSum) * 100, 1),
      long_close_pct: roundNum((totLongClose / quadSum) * 100, 1),
      short_close_pct: roundNum((totShortClose / quadSum) * 100, 1),
    },
  };
}
