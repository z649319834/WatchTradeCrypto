/**
 * 7 天滚动数据自动淘汰守护定时器
 */
import { configManager } from '../config/configManager.js';
import { dbManager } from './dbManager.js';

export class RollingDataCleaner {
  private timer: NodeJS.Timeout | null = null;

  public start(): void {
    if (this.timer) return;
    this.runOnce();
    const intervalSec = Math.max(60, Number(configManager.getConfig().storage.clean_interval_seconds || 3600));
    this.timer = setInterval(() => {
      try {
        this.runOnce();
      } catch (err) {
        console.warn('[RollingDataCleaner] 滚动清理任务异常:', err);
      }
    }, intervalSec * 1000);
    this.timer.unref();
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public runOnce(): Record<string, number> {
    const retentionDays = Number(configManager.getConfig().storage.retention_days || 7);
    const deleted = dbManager.purgeExpiredData(retentionDays);
    console.log(`[RollingDataCleaner] 完成 ${retentionDays} 天滚动存储清理:`, deleted);
    return deleted;
  }
}

export const rollingCleaner = new RollingDataCleaner();
