"""
全局配置加载与动态热更新管理模块
支持从 config/config.yaml 读取配置，并在前端顶栏动态增删监控币种或调整大单阈值时持久化回磁盘。
"""
from __future__ import annotations

import os
import threading
from pathlib import Path
from typing import Any, Dict, List

try:
    import yaml
except ImportError:
    yaml = None  # type: ignore[assignment]

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG_PATH = PROJECT_ROOT / "config" / "config.yaml"


class ConfigManager:
    """线程安全的全局配置管理器"""

    def __init__(self, config_path: Path = DEFAULT_CONFIG_PATH) -> None:
        self._config_path = config_path
        self._lock = threading.RLock()
        self._data: Dict[str, Any] = {}
        self.reload()

    def reload(self) -> Dict[str, Any]:
        """从 YAML 配置文件重新加载最新配置"""
        with self._lock:
            if yaml is None or not self._config_path.exists():
                self._data = self._build_fallback_config()
                return self._data
            with open(self._config_path, "r", encoding="utf-8") as file_obj:
                loaded = yaml.safe_load(file_obj) or {}
            self._data = loaded
            # 统一将交易对规范化为大写去空格格式
            raw_symbols = self._data.get("symbols", ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT"])
            self._data["symbols"] = self._normalize_symbols(raw_symbols)
            return self._data

    @staticmethod
    def _normalize_symbols(symbols: List[str]) -> List[str]:
        """规范化并去重币种列表"""
        seen = set()
        normalized: List[str] = []
        for item in symbols:
            clean = str(item or "").strip().upper().replace("/", "").replace("-", "")
            if clean and clean.isalnum() and len(clean) <= 20 and clean not in seen:
                seen.add(clean)
                normalized.append(clean)
        return normalized or ["BTCUSDT", "ETHUSDT"]

    @staticmethod
    def _build_fallback_config() -> Dict[str, Any]:
        """当配置文件缺失时的安全兜底配置"""
        return {
            "symbols": ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT"],
            "server": {"host": "0.0.0.0", "port": 8000},
            "storage": {
                "db_path": "data/crypto_monitor.db",
                "retention_days": 7,
                "clean_interval_seconds": 3600,
                "batch_flush_interval_ms": 1000,
            },
            "collector": {
                "binance_futures_ws": "wss://fstream.binance.com/stream",
                "binance_spot_ws": "wss://stream.binance.com:9443/stream",
                "binance_futures_rest": "https://fapi.binance.com",
                "binance_spot_rest": "https://api.binance.com",
                "hyperliquid_info_api": "https://api.hyperliquid.xyz/info",
                "enable_spot_stream": True,
                "enable_hyperliquid_whales": True,
                "cluster_window_ms": 50,
                "oi_poll_interval_seconds": 30,
                "whale_poll_interval_seconds": 45,
            },
            "large_trade_thresholds": {
                "default": 50000.0,
                "BTCUSDT": 150000.0,
                "ETHUSDT": 80000.0,
                "SOLUSDT": 40000.0,
            },
            "whale_tracker": {
                "min_position_usd": 500000.0,
                "min_delta_alert_usd": 100000.0,
                "tracked_addresses": [],
            },
            "microstructure": {
                "depth_range_pct": 0.03,
                "wall_min_multiple": 3.5,
                "age_tau_seconds": 90.0,
                "spoof_approach_pct": 0.0018,
                "spoof_pull_ratio": 0.80,
                "iceberg_fill_ratio": 1.50,
                "target_price_bins": 60,
                "value_area_pct": 0.70,
            },
            "decision": {
                "grade_a_threshold": 80,
                "grade_b_threshold": 65,
                "cooldown_seconds": 300,
                "atr_period": 14,
                "short_stop_atr_mult": 1.2,
                "long_stop_atr_mult": 1.8,
            },
        }

    def get_symbols(self) -> List[str]:
        """获取当前常驻监听的自选币种列表"""
        with self._lock:
            return list(self._data.get("symbols", ["BTCUSDT", "ETHUSDT"]))

    def add_symbol(self, symbol: str) -> List[str]:
        """动态添加新的监控币种并写回配置文件"""
        clean = str(symbol or "").strip().upper().replace("/", "").replace("-", "")
        if not clean or not clean.isalnum() or len(clean) > 20:
            raise ValueError("无效的交易对格式，请输入如 BTCUSDT 或 PEPEUSDT 格式")
        with self._lock:
            symbols = list(self._data.get("symbols", []))
            if clean not in symbols:
                symbols.append(clean)
                self._data["symbols"] = symbols
                self._persist()
            return list(symbols)

    def remove_symbol(self, symbol: str) -> List[str]:
        """动态移除监控币种（至少保留 1 个币种防止空转）并写回配置文件"""
        clean = str(symbol or "").strip().upper()
        with self._lock:
            symbols = list(self._data.get("symbols", []))
            if clean in symbols and len(symbols) > 1:
                symbols.remove(clean)
                self._data["symbols"] = symbols
                self._persist()
            return list(symbols)

    def get_large_trade_threshold(self, symbol: str) -> float:
        """获取指定币种的大额主动买卖全局弹窗阈值（USDT）"""
        with self._lock:
            thresholds = self._data.get("large_trade_thresholds", {})
            return float(thresholds.get(symbol.upper(), thresholds.get("default", 50000.0)))

    def update_large_trade_threshold(self, symbol: str, threshold_usdt: float) -> float:
        """动态更新大额买卖提醒阈值"""
        safe_val = max(1000.0, float(threshold_usdt))
        with self._lock:
            thresholds = self._data.setdefault("large_trade_thresholds", {})
            key = symbol.upper() if symbol and symbol.lower() != "default" else "default"
            thresholds[key] = safe_val
            self._persist()
            return safe_val

    def get_section(self, section: str) -> Dict[str, Any]:
        """获取指定配置节的浅拷贝"""
        with self._lock:
            val = self._data.get(section, {})
            return dict(val) if isinstance(val, dict) else {}

    def get_db_path(self) -> Path:
        """获取本地 SQLite 数据库绝对路径"""
        storage_cfg = self.get_section("storage")
        rel_path = storage_cfg.get("db_path", "data/crypto_monitor.db")
        full_path = PROJECT_ROOT / rel_path
        os.makedirs(full_path.parent, exist_ok=True)
        return full_path

    def _persist(self) -> None:
        """将内存配置安全持久化回 YAML 文件"""
        if yaml is None:
            return
        os.makedirs(self._config_path.parent, exist_ok=True)
        with open(self._config_path, "w", encoding="utf-8") as file_obj:
            yaml.safe_dump(self._data, file_obj, allow_unicode=True, sort_keys=False)


config_manager = ConfigManager()
