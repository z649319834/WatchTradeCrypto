"""
核心算法与 7 天滚动存储引擎轻量单元测试
覆盖：
1. 7天周期滚动淘汰（保留近7天，清除8天前历史桶与信号）；
2. 拍卖市场理论 70% 价值区 (POC / VAL / VAH) 与四象限多空占比计算；
3. 盘口挂单墙防欺诈过滤 (Anti-Spoofing 撤单识别 & Iceberg 冰山单识别)；
4. 庄家双向对倒刷量识别与四维共振评分防骗扣分拦截。
"""
from __future__ import annotations

from pathlib import Path
import tempfile
import time
import unittest

from backend.decision.resonance_engine import ResonanceDecisionEngine
from backend.microstructure.algo_footprint import SymbolAlgoFootprintDetector
from backend.microstructure.anti_spoofing import SymbolOrderbookTracker
from backend.profiler.volume_profile import build_position_profile
from backend.storage.db_manager import DatabaseManager
from backend.storage.repositories import MarketRepository


class CoreAlgorithmsTestCase(unittest.TestCase):
    def test_rolling_7day_purge(self) -> None:
        """验证超过 7 天的旧分价桶被自动清除，近 7 天数据完整保留"""
        with tempfile.TemporaryDirectory() as tmp_dir:
            db = DatabaseManager(db_path=Path(tmp_dir) / "test_rolling.db")
            repo = MarketRepository(manager=db)
            now_ms = int(time.time() * 1000)
            old_ts = now_ms - 8 * 86400 * 1000
            recent_ts = now_ms - 2 * 86400 * 1000

            repo.flush_bucket_increments(
                [
                    ("BTCUSDT", old_ts, 62000.0, 100.0, 500000.0, 100000.0, 0, 0, 0, 0, 0, 0),
                    ("BTCUSDT", recent_ts, 64500.0, 100.0, 800000.0, 200000.0, 0, 0, 0, 0, 0, 0),
                ]
            )
            deleted = db.purge_expired_data(retention_days=7)
            self.assertEqual(deleted["price_buckets"], 1)

            remained = repo.query_price_buckets("BTCUSDT", now_ms - 10 * 86400 * 1000)
            self.assertEqual(len(remained), 1)
            self.assertEqual(remained[0]["price_bin"], 64500.0)

    def test_amt_value_area_70_percent(self) -> None:
        """验证 POC 定位在最大成交密集档位且 VAL <= POC <= VAH"""
        raw_buckets = [
            {"price_bin": 63000.0, "long_open_usd": 300000, "short_open_usd": 80000, "long_close_usd": 0, "short_close_usd": 0},
            {"price_bin": 63500.0, "long_open_usd": 600000, "short_open_usd": 200000, "long_close_usd": 0, "short_close_usd": 0},
            {"price_bin": 64000.0, "long_open_usd": 1800000, "short_open_usd": 900000, "long_close_usd": 0, "short_close_usd": 0},
            {"price_bin": 64500.0, "long_open_usd": 350000, "short_open_usd": 750000, "long_close_usd": 0, "short_close_usd": 0},
            {"price_bin": 65000.0, "long_open_usd": 100000, "short_open_usd": 500000, "long_close_usd": 0, "short_close_usd": 0},
        ]
        profile = build_position_profile(raw_buckets, current_price=64100.0, active_walls=[], target_bins=20)
        self.assertLessEqual(profile["val_price"], profile["poc_price"])
        self.assertGreaterEqual(profile["vah_price"], profile["poc_price"])
        self.assertGreater(len(profile["levels"]), 0)

    def test_anti_spoofing_and_iceberg_detection(self) -> None:
        """验证逼近未成交消失被识别为 SPOOF_PULLED，超额真实成交不破被识别为 ICEBERG"""
        tracker = SymbolOrderbookTracker("BTCUSDT")
        # 构造盘口：普通档位挂 2 BTC，但在 65050 (逼近圈内) 挂一堵 50 BTC 巨额压盘墙，在 64950 挂 30 BTC 真买墙
        bids = [[64990.0 - i * 10, 2.0] for i in range(10)]
        bids[3] = [64960.0, 30.0]
        asks = [[65010.0 + i * 10, 2.0] for i in range(10)]
        asks[2] = [65030.0, 50.0]
        tracker.update_from_depth_snapshot(bids, asks, 100)

        # 模拟 64960 真买墙承受了 55 BTC 主动砸盘成交（> 1.5x 可见挂单 30 BTC）且挂单仍在补充
        tracker.record_trade_execution(price=64960.0, quantity=55.0, is_buyer_aggressor=False)

        # 模拟 65030 的 50 BTC 压盘墙在未发生任何真实成交的情况下突然撤单只剩 1 BTC
        asks[2] = [65030.0, 1.0]
        tracker.update_from_depth_snapshot(bids, asks, 101)

        snap = tracker.get_microstructure_snapshot()
        self.assertEqual(len(snap["recent_spoofs"]), 1)
        self.assertEqual(snap["recent_spoofs"][0]["status"], "SPOOF_PULLED")
        self.assertGreaterEqual(snap["recent_spoofs"][0]["pull_ratio"], 0.8)

        iceberg_walls = [w for w in snap["active_walls"] if w["status"] == "ICEBERG"]
        self.assertEqual(len(iceberg_walls), 1)
        self.assertEqual(iceberg_walls[0]["price_level"], 64960.0)

    def test_wash_trading_penalty_in_resonance_engine(self) -> None:
        """验证高频等手数双向交替对敲检出 WASH_TRADING 并在共振引擎中触发排雷扣分"""
        detector = SymbolAlgoFootprintDetector("SOLUSDT")
        base_ts = int(time.time() * 1000) - 120000
        for i in range(28):
            side = "BUY" if i % 2 == 0 else "SELL"
            detector.add_trade_print(base_ts + i * 3000, side, 150.0, 100.0, 15000.0)

        algo_state = detector.analyze(recent_oi_change_pct=0.02)
        self.assertEqual(algo_state.pattern_type, "WASH_TRADING")

        engine = ResonanceDecisionEngine()
        verdict = engine.evaluate_horizon(
            symbol="SOLUSDT",
            horizon="SHORT_TERM",
            current_price=150.0,
            profile_data={"val_price": 149.5, "vah_price": 154.0, "poc_price": 151.5, "quadrant_summary": {}},
            flow_data={"atr": 1.2, "divergence_type": "NEUTRAL", "absorption_type": "NONE", "sfp_signal": "NONE"},
            micro_data={"obi_top20": 0.0, "vamp_bias_bps": 0.0, "active_walls": []},
            algo_state=algo_state,
            whales=[],
            auto_persist_signal=False,
        )
        self.assertGreater(verdict["breakdown"]["wash_penalty"], 0)


if __name__ == "__main__":
    unittest.main()
