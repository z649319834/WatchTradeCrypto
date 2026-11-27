"""
长短线四维 100 分制共振买卖决策引擎
严格遵循零未来函数对齐原则：
- 长线决策 (LONG_TERM · 以天为单位): 基于 7 天全量分价多空合约筹码 (VAL/VAH/POC) + 日/小时级双 CVD + 链上实名巨鲸净仓位；
- 短线决策 (SHORT_TERM · 以分钟为单位): 在长线价值区背景下，结合日内活跃筹码 + 被动吸收/强平出清 + SFP刺穿收回 + 盘口防欺诈真墙/VAMP/TWAP 指纹；
- 内置庄家对倒刷量排雷扣分与 ATR 三重屏障动态止损止盈定价。
"""
from __future__ import annotations

import threading
import time
import uuid
from typing import Any, Callable, Dict, List, Optional, Tuple

from backend.config import config_manager
from backend.models import AlgoFootprintState, DimensionBreakdown, TradingSignalRecord
from backend.storage.repositories import market_repo


def _round_price_like(val: float, ref_price: float) -> float:
    """按标的参考价格精度规范化小数位"""
    if ref_price >= 1000:
        return round(val, 2)
    if ref_price >= 10:
        return round(val, 3)
    if ref_price >= 1:
        return round(val, 4)
    return round(val, 6)


class ResonanceDecisionEngine:
    """长短线多维共振裁决与冷却防抖信号生成器"""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        # 冷却防抖记录: (symbol, horizon, direction) -> last_emit_ms
        self._cooldown_map: Dict[Tuple[str, str, str], int] = {}
        self._signal_listeners: List[Callable[[Dict[str, Any]], None]] = []

    def register_listener(self, callback: Callable[[Dict[str, Any]], None]) -> None:
        """注册新信号实时广播监听器（供 WebSocket 网关挂载）"""
        self._signal_listeners.append(callback)

    def evaluate_horizon(
        self,
        symbol: str,
        horizon: str,
        current_price: float,
        profile_data: Dict[str, Any],
        flow_data: Dict[str, Any],
        micro_data: Dict[str, Any],
        algo_state: AlgoFootprintState,
        whales: List[Dict[str, Any]],
        auto_persist_signal: bool = True,
    ) -> Dict[str, Any]:
        """
        对单个周期维度（LONG_TERM 长线天级 / SHORT_TERM 短线分钟级）执行双向四维共振评分，
        选出占优方向并计算完整入场区间、ATR 止损位、TP1/TP2 止盈位与白话拆解依据。
        """
        if current_price <= 0:
            return self._empty_verdict(symbol, horizon)

        dec_cfg = config_manager.get_section("decision")
        grade_a_min = int(dec_cfg.get("grade_a_threshold", 80))
        grade_b_min = int(dec_cfg.get("grade_b_threshold", 65))
        cooldown_sec = int(dec_cfg.get("cooldown_seconds", 300))

        val_p = float(profile_data.get("val_price") or current_price * 0.985)
        vah_p = float(profile_data.get("vah_price") or current_price * 1.015)
        poc_p = float(profile_data.get("poc_price") or current_price)
        dom_long_p = float(profile_data.get("dominant_long_zone") or val_p)
        dom_short_p = float(profile_data.get("dominant_short_zone") or vah_p)
        quad = profile_data.get("quadrant_summary", {})

        raw_atr = float(flow_data.get("atr") or 0.0)
        fallback_pct = 0.018 if horizon == "LONG_TERM" else 0.0055
        atr = max(raw_atr, current_price * fallback_pct)
        va_span = max(vah_p - val_p, atr * 1.5)

        # 分别评估【做多共振分】与【做空共振分】
        long_score, long_bd = self._score_direction(
            direction="LONG",
            horizon=horizon,
            price=current_price,
            val_p=val_p,
            vah_p=vah_p,
            poc_p=poc_p,
            va_span=va_span,
            quad=quad,
            flow_data=flow_data,
            micro_data=micro_data,
            algo_state=algo_state,
            whales=whales,
        )
        short_score, short_bd = self._score_direction(
            direction="SHORT",
            horizon=horizon,
            price=current_price,
            val_p=val_p,
            vah_p=vah_p,
            poc_p=poc_p,
            va_span=va_span,
            quad=quad,
            flow_data=flow_data,
            micro_data=micro_data,
            algo_state=algo_state,
            whales=whales,
        )

        if long_score >= short_score:
            chosen_dir = "LONG"
            chosen_score = long_score
            chosen_bd = long_bd
        else:
            chosen_dir = "SHORT"
            chosen_score = short_score
            chosen_bd = short_bd

        # 计算 ATR 三重屏障建仓带、止损价与第一/第二止盈价
        stop_mult = float(
            dec_cfg.get("long_stop_atr_mult", 1.8)
            if horizon == "LONG_TERM"
            else dec_cfg.get("short_stop_atr_mult", 1.2)
        )

        if chosen_dir == "LONG":
            anchor_support = min(current_price, max(val_p, dom_long_p)) if horizon == "LONG_TERM" else min(current_price, dom_long_p if abs(current_price - dom_long_p) <= atr * 2.0 else current_price)
            entry_low = _round_price_like(anchor_support - 0.18 * atr, current_price)
            entry_high = _round_price_like(anchor_support + 0.22 * atr, current_price)
            stop_loss = _round_price_like(entry_low - stop_mult * atr, current_price)
            risk = max(current_price * 0.002, ((entry_low + entry_high) / 2.0) - stop_loss)
            tp1_candidate = max(poc_p, entry_high + 1.8 * risk)
            tp2_candidate = max(vah_p, entry_high + 3.0 * risk)
            tp1 = _round_price_like(tp1_candidate, current_price)
            tp2 = _round_price_like(tp2_candidate, current_price)
            reward = tp2 - ((entry_low + entry_high) / 2.0)
        else:
            anchor_resist = max(current_price, min(vah_p, dom_short_p)) if horizon == "LONG_TERM" else max(current_price, dom_short_p if abs(dom_short_p - current_price) <= atr * 2.0 else current_price)
            entry_low = _round_price_like(anchor_resist - 0.22 * atr, current_price)
            entry_high = _round_price_like(anchor_resist + 0.18 * atr, current_price)
            stop_loss = _round_price_like(entry_high + stop_mult * atr, current_price)
            risk = max(current_price * 0.002, stop_loss - ((entry_low + entry_high) / 2.0))
            tp1_candidate = min(poc_p, entry_low - 1.8 * risk)
            tp2_candidate = min(val_p, entry_low - 3.0 * risk)
            tp1 = _round_price_like(tp1_candidate, current_price)
            tp2 = _round_price_like(tp2_candidate, current_price)
            reward = ((entry_low + entry_high) / 2.0) - tp2

        rr_ratio = round(max(1.1, reward / max(1e-9, risk)), 2)

        if chosen_score >= grade_a_min:
            grade = "A"
            action_label = "⭐ A级强共振 · 建议做多" if chosen_dir == "LONG" else "⭐ A级强共振 · 建议做空"
        elif chosen_score >= grade_b_min:
            grade = "B"
            action_label = "📌 B级偏强 · 逢低做多" if chosen_dir == "LONG" else "📌 B级偏空 · 逢高做空"
        else:
            grade = "WAIT"
            action_label = "⚖️ 震荡均衡区 · 建议观望等待边缘位"

        horizon_cn = "7天日线级" if horizon == "LONG_TERM" else "日内分钟级"
        dir_cn = "做多建仓" if chosen_dir == "LONG" else "做空布防"
        summary = (
            f"[{horizon_cn}] 综合得分 {chosen_score}/100，偏向{dir_cn}；"
            f"核心关注区间 {entry_low} ~ {entry_high}，防守止损 {stop_loss}，预期盈亏比 {rr_ratio}R。"
        )

        # 若达到 B 级或 A 级阈值，执行防抖校验后写入 7 天历史信号表并广播
        emitted_signal: Optional[Dict[str, Any]] = None
        if auto_persist_signal and grade in ("A", "B"):
            now_ms = int(time.time() * 1000)
            cd_key = (symbol.upper(), horizon, chosen_dir)
            with self._lock:
                last_ms = self._cooldown_map.get(cd_key, 0)
                if now_ms - last_ms >= cooldown_sec * 1000:
                    self._cooldown_map[cd_key] = now_ms
                    sig_record = TradingSignalRecord(
                        id=f"sig_{symbol.upper()}_{horizon[:1]}_{now_ms}_{uuid.uuid4().hex[:6]}",
                        symbol=symbol.upper(),
                        horizon=horizon,
                        grade=grade,
                        direction=chosen_dir,
                        total_score=chosen_score,
                        trigger_price=_round_price_like(current_price, current_price),
                        entry_low=entry_low,
                        entry_high=entry_high,
                        stop_loss=stop_loss,
                        take_profit_1=tp1,
                        take_profit_2=tp2,
                        risk_reward=rr_ratio,
                        summary=summary,
                        breakdown=chosen_bd,
                        created_at=now_ms,
                    )
                    market_repo.insert_signal(sig_record)
                    emitted_signal = sig_record.to_dict()

        if emitted_signal:
            for listener in self._signal_listeners:
                try:
                    listener(emitted_signal)
                except Exception:
                    pass

        return {
            "symbol": symbol.upper(),
            "horizon": horizon,
            "grade": grade,
            "direction": chosen_dir,
            "action_label": action_label,
            "total_score": chosen_score,
            "long_score": long_score,
            "short_score": short_score,
            "current_price": _round_price_like(current_price, current_price),
            "entry_low": entry_low,
            "entry_high": entry_high,
            "stop_loss": stop_loss,
            "take_profit_1": tp1,
            "take_profit_2": tp2,
            "risk_reward": rr_ratio,
            "atr": _round_price_like(atr, current_price),
            "poc_price": poc_p,
            "val_price": val_p,
            "vah_price": vah_p,
            "summary": summary,
            "breakdown": chosen_bd.to_dict(),
        }

    def _score_direction(
        self,
        direction: str,
        horizon: str,
        price: float,
        val_p: float,
        vah_p: float,
        poc_p: float,
        va_span: float,
        quad: Dict[str, Any],
        flow_data: Dict[str, Any],
        micro_data: Dict[str, Any],
        algo_state: AlgoFootprintState,
        whales: List[Dict[str, Any]],
    ) -> Tuple[int, DimensionBreakdown]:
        """按 4 大核心维度（各满分 25 分）计算单方向共振得分与白话解释"""
        is_long = direction == "LONG"

        # 维度 1：位置阵地分 (0 ~ 25) —— 越靠近 VAL 下轨做多性价比越高；越靠近 VAH 上轨做空性价比越高
        pos_in_va = (price - val_p) / max(1e-9, va_span)  # 0.0 在 VAL, 1.0 在 VAH
        if is_long:
            if pos_in_va <= 0.18:
                loc_score = 24
                loc_reason = f"现价处于价值区下轨 VAL ({val_p}) 黄金支撑带附近，安全边际极高"
            elif pos_in_va <= 0.42:
                loc_score = 18
                loc_reason = f"现价位于筹码中枢 POC ({poc_p}) 下方偏低成本区，具备向上回归空间"
            elif pos_in_va <= 0.65:
                loc_score = 11
                loc_reason = "现价处于价值区中部均衡争夺带，位置优势一般"
            else:
                loc_score = 5
                loc_reason = f"现价已靠近上方阻力区 VAH ({vah_p})，追多位置偏高"
        else:
            if pos_in_va >= 0.82:
                loc_score = 24
                loc_reason = f"现价触及价值区上轨 VAH ({vah_p}) 强空头压制带，盈亏比优越"
            elif pos_in_va >= 0.58:
                loc_score = 18
                loc_reason = f"现价位于筹码中枢 POC ({poc_p}) 上方溢价区，存在回落引力"
            elif pos_in_va >= 0.35:
                loc_score = 11
                loc_reason = "现价处于多空均衡中轴附近，做空位置优势一般"
            else:
                loc_score = 5
                loc_reason = f"现价已深入下方多头护盘带 VAL ({val_p})，低位追空风险较高"

        # 维度 2：4 象限持仓归因 + 链上实名巨鲸印证分 (0 ~ 25)
        long_open_pct = float(quad.get("long_open_pct", 25.0))
        short_open_pct = float(quad.get("short_open_pct", 25.0))
        whale_long_usd = sum(float(w.get("position_usd", 0.0)) for w in whales if w.get("side") == "LONG")
        whale_short_usd = sum(float(w.get("position_usd", 0.0)) for w in whales if w.get("side") == "SHORT")
        whale_tot = whale_long_usd + whale_short_usd

        pos_score = 12
        reasons_2: List[str] = []
        if is_long:
            if long_open_pct > short_open_pct + 4.0:
                pos_score += 7
                reasons_2.append(f"合约真多头开仓占比({long_open_pct:.1f}%)显著压过空开({short_open_pct:.1f}%)")
            elif long_open_pct >= short_open_pct:
                pos_score += 3
                reasons_2.append(f"多空主动建仓基本持平({long_open_pct:.1f}% vs {short_open_pct:.1f}%)")
            if whale_tot > 0 and whale_long_usd >= whale_short_usd * 1.15:
                pos_score += 6
                reasons_2.append(f"链上实名巨鲸净偏多(${whale_long_usd / 1e6:.2f}M 多 vs ${whale_short_usd / 1e6:.2f}M 空)")
        else:
            if short_open_pct > long_open_pct + 4.0:
                pos_score += 7
                reasons_2.append(f"合约真空头主动建仓占比({short_open_pct:.1f}%)压制多头({long_open_pct:.1f}%)")
            elif short_open_pct >= long_open_pct:
                pos_score += 3
                reasons_2.append(f"空头建仓与多头拉锯({short_open_pct:.1f}% vs {long_open_pct:.1f}%)")
            if whale_tot > 0 and whale_short_usd >= whale_long_usd * 1.15:
                pos_score += 6
                reasons_2.append(f"链上实名巨鲸净偏空(${whale_short_usd / 1e6:.2f}M 空 vs ${whale_long_usd / 1e6:.2f}M 多)")

        pos_score = min(25, max(4, pos_score))
        pos_reason = "；".join(reasons_2) if reasons_2 else "多空主力持仓结构处于换手过渡态"

        # 维度 3：现货 vs 合约双 CVD 背离 & 被动吸收分 (0 ~ 25)
        div_type = flow_data.get("divergence_type", "NEUTRAL")
        abs_type = flow_data.get("absorption_type", "NONE")
        spot_net = float(flow_data.get("spot_net_delta", 0.0))

        flow_score = 11
        reasons_3: List[str] = []
        if is_long:
            if div_type == "BULLISH_SPOT_ACCUMULATION":
                flow_score += 8
                reasons_3.append("现货 CVD 逆势净流入吸筹（看涨背离）")
            elif spot_net > 0:
                flow_score += 4
                reasons_3.append("现货市场保持主动净买入")
            if abs_type == "BULLISH_ABSORPTION":
                flow_score += 6
                reasons_3.append("下方出现天量抛盘砸不穿（被动多头限价吸收）")
        else:
            if div_type == "BEARISH_PERP_BAIT":
                flow_score += 8
                reasons_3.append("合约急拉但现货趁机净流出派发（诱多看跌背离）")
            elif spot_net < 0:
                flow_score += 4
                reasons_3.append("现货市场呈主动净卖出流出")
            if abs_type == "BEARISH_ABSORPTION":
                flow_score += 6
                reasons_3.append("上方出现买盘猛冲涨不动（被动空头限价压盘）")

        flow_score = min(25, max(4, flow_score))
        flow_reason = "；".join(reasons_3) if reasons_3 else "现货与合约资金流尚无极端单边背离"

        # 维度 4：结构反转 SFP + 盘口防欺诈真墙/VAMP + 算法拆单扳机分 (0 ~ 25)
        sfp = flow_data.get("sfp_signal", "NONE")
        obi = float(micro_data.get("obi_top20", 0.0))
        vamp_bps = float(micro_data.get("vamp_bias_bps", 0.0))
        walls = micro_data.get("active_walls", [])

        trig_score = 10
        reasons_4: List[str] = []
        if is_long:
            if sfp == "BULLISH_SFP_SWEEP":
                trig_score += 6
                reasons_4.append("完成刺穿前低止损池并收回（SFP看涨结构）")
            real_bid_walls = [w for w in walls if w.get("side") == "BID" and w.get("status") in ("CONFIRMED_WALL", "ICEBERG")]
            if real_bid_walls:
                trig_score += 5
                reasons_4.append(f"下方存在 {len(real_bid_walls)} 处经防欺诈验证的驻留真买墙/冰山单护盘")
            if obi > 0.12 or vamp_bps > 0.5:
                trig_score += 2
                reasons_4.append(f"盘口微观推力偏多(OBI={obi:+.2f})")
            if algo_state.pattern_type == "TWAP_BUY":
                trig_score += 4
                reasons_4.append("检出机构 TWAP 等频拆单持续买入")
        else:
            if sfp == "BEARISH_SFP_SWEEP":
                trig_score += 6
                reasons_4.append("刺穿前高流动性后迅速跌回（SFP看跌结构）")
            real_ask_walls = [w for w in walls if w.get("side") == "ASK" and w.get("status") in ("CONFIRMED_WALL", "ICEBERG")]
            if real_ask_walls:
                trig_score += 5
                reasons_4.append(f"上方存在 {len(real_ask_walls)} 处经防欺诈验证的真实压盘卖墙")
            if obi < -0.12 or vamp_bps < -0.5:
                trig_score += 2
                reasons_4.append(f"盘口微观推力偏空(OBI={obi:+.2f})")
            if algo_state.pattern_type == "TWAP_SELL":
                trig_score += 4
                reasons_4.append("检出机构 TWAP 等频拆单持续派发")

        trig_score = min(25, max(4, trig_score))
        trig_reason = "；".join(reasons_4) if reasons_4 else "等待微观盘口真墙或插针收回确认扳机"

        # 庄家双向对倒刷量排雷扣分
        wash_penalty = 0
        wash_warning = ""
        if algo_state.pattern_type == "WASH_TRADING":
            wash_penalty = 28
            wash_warning = algo_state.summary_text

        total = max(10, min(99, loc_score + pos_score + flow_score + trig_score - wash_penalty))
        breakdown = DimensionBreakdown(
            location_score=loc_score,
            location_reason=loc_reason,
            position_score=pos_score,
            position_reason=pos_reason,
            flow_cvd_score=flow_score,
            flow_cvd_reason=flow_reason,
            trigger_score=trig_score,
            trigger_reason=trig_reason,
            wash_penalty=wash_penalty,
            wash_warning=wash_warning,
        )
        return total, breakdown

    @staticmethod
    def _empty_verdict(symbol: str, horizon: str) -> Dict[str, Any]:
        return {
            "symbol": symbol.upper(),
            "horizon": horizon,
            "grade": "WAIT",
            "direction": "LONG",
            "action_label": "正在同步初始行情数据...",
            "total_score": 50,
            "long_score": 50,
            "short_score": 50,
            "current_price": 0.0,
            "entry_low": 0.0,
            "entry_high": 0.0,
            "stop_loss": 0.0,
            "take_profit_1": 0.0,
            "take_profit_2": 0.0,
            "risk_reward": 2.0,
            "atr": 0.0,
            "poc_price": 0.0,
            "val_price": 0.0,
            "vah_price": 0.0,
            "summary": "正在回填近 7 天多空筹码与 K 线数据...",
            "breakdown": DimensionBreakdown(12, "加载中", 12, "加载中", 13, "加载中", 13, "加载中").to_dict(),
        }


resonance_engine = ResonanceDecisionEngine()
