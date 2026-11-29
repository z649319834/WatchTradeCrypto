/**
 * 自适应价格档位分箱器 (Dynamic Tick Binning)
 * 根据当前价格与区间波动幅度自动推算 1 / 2 / 5 × 10^k 标准价格阶梯
 */

export function computeAdaptiveBinSize(
  referencePrice: number,
  priceRange = 0,
  targetBins = 55
): number {
  if (referencePrice <= 0 || !Number.isFinite(referencePrice)) {
    return 1.0;
  }

  const effectiveSpan =
    priceRange > referencePrice * 0.012 ? priceRange : referencePrice * 0.08;
  const rawStep = effectiveSpan / Math.max(15, targetBins);
  if (rawStep <= 0 || !Number.isFinite(rawStep)) {
    return 1.0;
  }

  const exponent = Math.floor(Math.log10(rawStep));
  const fraction = rawStep / Math.pow(10, exponent);

  let niceFraction = 10.0;
  if (fraction < 1.5) {
    niceFraction = 1.0;
  } else if (fraction < 3.5) {
    niceFraction = 2.0;
  } else if (fraction < 7.5) {
    niceFraction = 5.0;
  }

  const step = niceFraction * Math.pow(10, exponent);
  return step < 1.0 ? Number(step.toFixed(8)) : Number(step.toFixed(2));
}

export function snapToBin(price: number, binSize: number): number {
  if (binSize <= 0 || !Number.isFinite(binSize)) {
    return Number(price.toFixed(4));
  }
  const idx = Math.floor(price / binSize);
  const val = idx * binSize;
  const decimals = binSize < 1 ? Math.max(0, -Math.floor(Math.log10(binSize)) + 2) : 2;
  return Number(val.toFixed(Math.min(10, decimals)));
}
