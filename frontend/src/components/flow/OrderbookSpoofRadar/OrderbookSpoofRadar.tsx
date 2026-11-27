/**
 * 盘口挂单墙防欺诈过滤 (Anti-Spoofing / 冰山单) & 主力拆单算法指纹雷达面板
 */
import React from 'react';
import type { AlgoFootprintInfo, MicrostructureSnapshot } from '../../../types/market';
import { formatCryptoPrice, formatUsdCompact } from '../../../utils/formatters';
import { InfoTooltip } from '../../common/InfoTooltip/InfoTooltip';
import Styles from './OrderbookSpoofRadar.module.less';

interface OrderbookSpoofRadarProps {
  microstructure: MicrostructureSnapshot;
  algoFootprint: AlgoFootprintInfo;
}

export const OrderbookSpoofRadar: React.FC<OrderbookSpoofRadarProps> = React.memo(
  ({ microstructure, algoFootprint }) => {
    const obi = microstructure.obi_top20;
    const vampBps = microstructure.vamp_bias_bps;

    const algoClass =
      algoFootprint.pattern_type === 'WASH_TRADING'
        ? Styles['algo-warn']
        : algoFootprint.pattern_type === 'TWAP_BUY'
          ? Styles['algo-bull']
          : '';

    return (
      <div className={Styles['spoof-radar-root']}>
        {/* 上半卡：盘口防欺诈与微观推力 */}
        <div className={Styles['radar-card']}>
          <div className={Styles['card-header']}>
            <InfoTooltip termKey="ANTI_SPOOFING_WALL" label="现价 ±3% 盘口防欺诈真假墙" />
            <InfoTooltip termKey="VAMP_AND_OBI" label="微观推力" />
          </div>

          <div className={Styles['vamp-grid']}>
            <div className={Styles['metric-box']}>
              <div className={Styles['metric-name']}>前20档失衡度 (OBI)</div>
              <div className={`${Styles['metric-val']} ${obi >= 0 ? Styles['text-long'] : Styles['text-short']}`}>
                {obi >= 0 ? '+' : ''}
                {(obi * 100).toFixed(1)}% {obi > 0.12 ? '(买盘厚)' : obi < -0.12 ? '(压盘重)' : '(均衡)'}
              </div>
            </div>
            <div className={Styles['metric-box']}>
              <div className={Styles['metric-name']}>VAMP 微观重心偏离</div>
              <div
                className={`${Styles['metric-val']} ${vampBps >= 0 ? Styles['text-long'] : Styles['text-short']}`}
              >
                ${formatCryptoPrice(microstructure.vamp_price)} ({vampBps >= 0 ? '+' : ''}
                {vampBps.toFixed(1)} bps)
              </div>
            </div>
          </div>

          <div className={Styles['sub-caption']}>🛡️ 当前驻留挂单墙追踪 ({microstructure.active_walls.length})</div>
          <div className={Styles['wall-list']}>
            {microstructure.active_walls.length === 0 ? (
              <div className={Styles['wall-item']}>当前现价 ±3% 内暂无超额异常大单墙</div>
            ) : (
              microstructure.active_walls.slice(0, 6).map((w) => {
                const statusLabel =
                  w.status === 'ICEBERG'
                    ? '🧊 机构冰山真墙'
                    : w.status === 'CONFIRMED_WALL'
                      ? '🛡️ 已验证驻留真墙'
                      : '⏳ 新挂观察中';
                const tagCls =
                  w.status === 'ICEBERG'
                    ? Styles['tag-iceberg']
                    : w.status === 'CONFIRMED_WALL'
                      ? Styles['tag-real']
                      : Styles['tag-candidate'];
                return (
                  <div key={`${w.side}_${w.price_level}`} className={Styles['wall-item']}>
                    <div>
                      <span className={w.side === 'BID' ? Styles['text-long'] : Styles['text-short']}>
                        {w.side === 'BID' ? '买墙' : '卖墙'} ${formatCryptoPrice(w.price_level)}
                      </span>
                      <div>
                        {formatUsdCompact(w.visible_usd)} · 驻留 {Math.round(w.age_seconds)}s
                      </div>
                    </div>
                    <span className={`${Styles['wall-tag']} ${tagCls}`}>{statusLabel}</span>
                  </div>
                );
              })
            )}
          </div>

          {microstructure.recent_spoofs.length > 0 && (
            <>
              <div className={Styles['sub-caption']}>🚫 近期识破并剔除的 Spoofing 秒撤诱单</div>
              <div className={Styles['wall-list']}>
                {microstructure.recent_spoofs.slice(0, 3).map((sp, idx) => (
                  <div key={`sp_${sp.price_level}_${idx}`} className={Styles['wall-item']}>
                    <span>
                      假{sp.side === 'BID' ? '托单' : '压单'} ${formatCryptoPrice(sp.price_level)} (
                      {formatUsdCompact(sp.visible_usd)})
                    </span>
                    <span className={`${Styles['wall-tag']} ${Styles['tag-spoof']}`}>
                      撤单率 {(sp.pull_ratio * 100).toFixed(0)}% 已剔除
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        {/* 下半卡：TWAP 机构拆单指纹与庄家对倒刷量排雷 */}
        <div className={Styles['radar-card']}>
          <div className={Styles['card-header']}>
            <InfoTooltip termKey="ALGO_FOOTPRINT_TWAP" label="主力拆单算法指纹 & 对倒排雷" />
            <span className={Styles['text-gold']}>置信度 {algoFootprint.confidence.toFixed(0)}%</span>
          </div>

          <div className={`${Styles['algo-banner']} ${algoClass}`}>{algoFootprint.summary_text}</div>

          <div className={Styles['algo-stats']}>
            <span>时间间隔规律度: {(algoFootprint.interval_regularity * 100).toFixed(0)}%</span>
            <span>相同手数聚类度: {(algoFootprint.lot_clustering * 100).toFixed(0)}%</span>
            <span>高频手数: {algoFootprint.dominant_lot_size || '--'}</span>
          </div>
        </div>
      </div>
    );
  }
);
