"""
7 天滚动数据自动淘汰守护协程模块
定期清理超过配置保留天数（默认 7 天）的过期数据并触发 SQLite 增量空间回收。
"""
from __future__ import annotations

import asyncio
import logging

from backend.config import config_manager
from backend.storage.db_manager import db_manager

logger = logging.getLogger(__name__)


class RollingDataCleaner:
    """后台常驻的 7 天周期滚动清理器"""

    def __init__(self) -> None:
        self._running = False
        self._task: asyncio.Task | None = None

    async def start(self) -> None:
        """启动后台周期清理循环"""
        if self._running:
            return
        self._running = True
        # 启动时先执行一次清理，确保历史残留过期数据立即淘汰
        await asyncio.to_thread(self.run_once)
        self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        """优雅停止后台清理循环"""
        self._running = False
        if self._task and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass

    def run_once(self) -> dict:
        """手动或定时触发一次 7 天过期淘汰"""
        storage_cfg = config_manager.get_section("storage")
        retention_days = int(storage_cfg.get("retention_days", 7))
        deleted = db_manager.purge_expired_data(retention_days=retention_days)
        logger.info("完成 %d 天滚动存储清理: %s", retention_days, deleted)
        return deleted

    async def _loop(self) -> None:
        while self._running:
            storage_cfg = config_manager.get_section("storage")
            interval_sec = max(60, int(storage_cfg.get("clean_interval_seconds", 3600)))
            await asyncio.sleep(interval_sec)
            if not self._running:
                break
            try:
                await asyncio.to_thread(self.run_once)
            except Exception as exc:
                logger.warning("滚动清理任务执行异常: %s", exc)


rolling_cleaner = RollingDataCleaner()
