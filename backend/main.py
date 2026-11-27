"""
加密货币多空合约分布与高准确率买卖点监控系统 - 后端常驻服务主入口
启动方式: python3 -m backend.main
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import logging
from pathlib import Path
from typing import AsyncGenerator

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
import uvicorn

from backend.api.routes import router, ws_hub
from backend.collector.market_collector import collector_service
from backend.config import PROJECT_ROOT, config_manager
from backend.storage.rolling_cleaner import rolling_cleaner

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("WatchTradeCrypto")


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncGenerator[None, None]:
    """应用生命周期管理：启动 7 天滚动清理器与多市场后台常驻采集器"""
    loop = asyncio.get_running_loop()
    ws_hub.bind_loop(loop)
    collector_service.subscribe_events(ws_hub.broadcast_from_any_thread)

    logger.info("正在启动 7 天滚动存储清理器与多源常驻采集服务...")
    await rolling_cleaner.start()
    await collector_service.start()
    logger.info("后台常驻采集与分析引擎就绪！监控币种: %s", config_manager.get_symbols())
    try:
        yield
    finally:
        logger.info("正在优雅停止后台采集与存储服务...")
        await collector_service.stop()
        await rolling_cleaner.stop()


app = FastAPI(
    title="WatchTradeCrypto - 加密货币多空筹码与买卖点分析引擎",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(router)

# 若前端已完成生产构建，支持单端口静态托管
FRONTEND_DIST = PROJECT_ROOT / "frontend" / "dist"
if FRONTEND_DIST.exists():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIST), html=True), name="frontend")


def main() -> None:
    srv_cfg = config_manager.get_section("server")
    host = str(srv_cfg.get("host", "0.0.0.0"))
    port = int(srv_cfg.get("port", 8000))
    uvicorn.run("backend.main:app", host=host, port=port, reload=False)


if __name__ == "__main__":
    main()
