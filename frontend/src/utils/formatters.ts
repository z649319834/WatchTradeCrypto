/**
 * 数值、价格、金额与【北京时间 UTC+8】时间戳统一格式化工具函数
 * 所有时间转换均强制锚定东八区 (+08:00)，不受浏览器代理或系统时区偏移影响
 */

const BEIJING_OFFSET_MS = 8 * 3600 * 1000;

/** 格式化美元大额数值（如 $2.45M / $185.2K / $8,420） */
export function formatUsdCompact(value: number, showPlus = false): string {
  const abs = Math.abs(value || 0);
  const sign = value < 0 ? '-' : showPlus && value > 0 ? '+' : '';
  if (abs >= 1_000_000_000) {
    return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  }
  if (abs >= 1_000_000) {
    return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  }
  if (abs >= 1_000) {
    return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  }
  return `${sign}$${abs.toFixed(0)}`;
}

/** 按币种价格量级自适应格式化价格精度 */
export function formatCryptoPrice(price: number): string {
  if (!Number.isFinite(price) || price <= 0) return '--';
  if (price >= 1000) {
    return price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  if (price >= 10) {
    return price.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
  }
  if (price >= 1) {
    return price.toFixed(4);
  }
  return price.toFixed(6);
}

/** 强制按北京时间 (UTC+8) 格式化时分秒（含毫秒可选） */
export function formatTimeHms(tsMs: number, withMs = false): string {
  if (!tsMs) return '--:--:--';
  const bjDate = new Date(tsMs + BEIJING_OFFSET_MS);
  const hh = String(bjDate.getUTCHours()).padStart(2, '0');
  const mm = String(bjDate.getUTCMinutes()).padStart(2, '0');
  const ss = String(bjDate.getUTCSeconds()).padStart(2, '0');
  if (!withMs) return `${hh}:${mm}:${ss}`;
  const ms = String(bjDate.getUTCMilliseconds()).padStart(3, '0').slice(0, 2);
  return `${hh}:${mm}:${ss}.${ms}`;
}

/** 强制按北京时间 (UTC+8) 格式化月日时分 */
export function formatDateShort(tsMs: number): string {
  if (!tsMs) return '--';
  const bjDate = new Date(tsMs + BEIJING_OFFSET_MS);
  const mo = String(bjDate.getUTCMonth() + 1).padStart(2, '0');
  const da = String(bjDate.getUTCDate()).padStart(2, '0');
  const hh = String(bjDate.getUTCHours()).padStart(2, '0');
  const mm = String(bjDate.getUTCMinutes()).padStart(2, '0');
  return `${mo}-${da} ${hh}:${mm}`;
}

/** 缩略显示链上钱包地址 */
export function shortenAddress(addr: string): string {
  if (!addr || addr.length < 12) return addr || '--';
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

/** 翻译成交流水四象限动作标签 */
export function formatActionLabel(actionType: string): {
  label: string;
  tone: 'long' | 'short' | 'liq-long' | 'liq-short';
} {
  switch (actionType) {
    case 'LONG_OPEN':
      return { label: '主动买·多头开仓', tone: 'long' };
    case 'SHORT_CLOSE':
      return { label: '主动买·空头平仓', tone: 'long' };
    case 'SPOT_BUY':
      return { label: '现货真金主动买', tone: 'long' };
    case 'SHORT_LIQ':
      return { label: '💥 空单爆仓买回', tone: 'liq-short' };
    case 'SHORT_OPEN':
      return { label: '主动卖·空头开仓', tone: 'short' };
    case 'LONG_CLOSE':
      return { label: '主动卖·多头平仓', tone: 'short' };
    case 'SPOT_SELL':
      return { label: '现货主动砸盘卖', tone: 'short' };
    case 'LONG_LIQ':
      return { label: '💥 多单爆仓强平', tone: 'liq-long' };
    default:
      return { label: actionType, tone: 'long' };
  }
}

/** 翻译巨鲸仓位动作标签 */
export function formatWhaleAction(action: string): string {
  switch (action) {
    case 'NEW_OPEN':
      return '🆕 新建重仓';
    case 'ADD_POS':
      return '➕ 持续加仓';
    case 'REDUCE_POS':
      return '➖ 减仓止盈';
    case 'REVERSE_POS':
      return '🔄 多空反手';
    case 'CLOSE_ALL':
      return '⏹️ 清仓离场';
    default:
      return '🛡️ 稳健持仓';
  }
}
