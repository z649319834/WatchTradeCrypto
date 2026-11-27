/**
 * 全局常驻顶栏组件 (AppHeader)
 * 集成：
 * 1. 四大功能路由 Tab（交易流水 / 多空筹码 / 巨鲸动向 / 买卖信号）；
 * 2. 活跃币种快捷胶囊切换 + [+ 增删监测币种] 管理浮层；
 * 3. 🔔 买卖提示音开关（支持试听买单/卖单/巨鲸音效）、全局弹窗过滤与大额阈值设置、历史未读提醒回看；
 * 4. ⏱️ 自定义自动刷新时间间隔选择器（实时流 / 3s / 5s / 15s / 30s / 手动刷新）；
 * 5. 💾 7天滚动 SQLite 存储占用与一键清理/缺口回填浮层。
 */
import React, { useEffect, useRef, useState } from 'react';
import { NavLink } from 'react-router-dom';
import { useGlobalAlerts } from '../../../context/GlobalAlertContext';
import { useGlobalSettings } from '../../../context/GlobalSettingsContext';
import { apiClient } from '../../../services/apiClient';
import type { RefreshIntervalOption } from '../../../types/market';
import { formatCryptoPrice, formatTimeHms } from '../../../utils/formatters';
import Styles from './AppHeader.module.less';

type OpenMenuType = 'NONE' | 'SYMBOLS' | 'ALERTS' | 'STORAGE';

export const AppHeader: React.FC = () => {
  const {
    symbols,
    activeSymbol,
    setActiveSymbol,
    tickersMap,
    thresholdsMap,
    systemStatus,
    refreshIntervalMs,
    setRefreshIntervalMs,
    triggerManualRefresh,
    alertPrefs,
    updateAlertPrefs,
    addMonitorSymbol,
    removeMonitorSymbol,
    updateSymbolLargeThreshold,
    refreshSystemStatus,
  } = useGlobalSettings();

  const { alertHistory, unreadCount, markAllRead, playPreviewSound, wsConnected } = useGlobalAlerts();

  const [openMenu, setOpenMenu] = useState<OpenMenuType>('NONE');
  const [newSymbolInput, setNewSymbolInput] = useState('');
  const [thresholdInput, setThresholdInput] = useState('');
  const [opMessage, setOpMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const headerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const curThresh = thresholdsMap[activeSymbol] ?? thresholdsMap.default ?? 50000;
    setThresholdInput(String(curThresh));
  }, [activeSymbol, thresholdsMap]);

  // 点击顶栏外部自动收起下拉浮层
  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (headerRef.current && !headerRef.current.contains(e.target as Node)) {
        setOpenMenu('NONE');
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const toggleMenu = (menu: OpenMenuType) => {
    setOpMessage('');
    if (menu === 'ALERTS') {
      markAllRead();
    }
    setOpenMenu((prev) => (prev === menu ? 'NONE' : menu));
  };

  const handleAddSymbol = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSymbolInput.trim() || busy) return;
    setBusy(true);
    setOpMessage('');
    try {
      await addMonitorSymbol(newSymbolInput.trim());
      setNewSymbolInput('');
      setOpMessage('已添加并启动近7天数据回填');
    } catch (err) {
      setOpMessage(err instanceof Error ? err.message : '添加失败');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveThreshold = async () => {
    const num = Number(thresholdInput);
    if (!Number.isFinite(num) || num < 1000) {
      setOpMessage('请输入不低于 1000 USDT 的有效阈值');
      return;
    }
    setBusy(true);
    try {
      await updateSymbolLargeThreshold(activeSymbol, num);
      setOpMessage(`已更新 ${activeSymbol} 大单提醒阈值为 $${num.toLocaleString()}`);
    } finally {
      setBusy(false);
    }
  };

  const handlePurge = async () => {
    setBusy(true);
    try {
      await apiClient.purgeExpiredStorage();
      await refreshSystemStatus();
      setOpMessage('已完成 7 天滚动过期清理与空间回收');
    } finally {
      setBusy(false);
    }
  };

  const handleBackfill = async () => {
    setBusy(true);
    try {
      await apiClient.backfillStorage();
      await refreshSystemStatus();
      setOpMessage('已完成全币种近期 K 线与筹码缺口回填');
    } finally {
      setBusy(false);
    }
  };

  const storage = systemStatus?.storage;
  const isLive = systemStatus?.connection_mode === 'LIVE_STREAM' && wsConnected;

  return (
    <header ref={headerRef} className={Styles['app-header-root']}>
      {/* 1. 品牌与四大业务功能路由 Tab */}
      <div className={Styles['brand-and-tabs']}>
        <div className={Styles['brand-box']}>
          <span className={Styles['brand-dot']} />
          <span>WatchTradeCrypto</span>
        </div>

        <nav className={Styles['nav-tabs']}>
          <NavLink
            to="/trade-flow"
            className={({ isActive }) =>
              `${Styles['tab-link']} ${isActive ? Styles['tab-link-active'] : ''}`
            }
          >
            🌊 交易流水
          </NavLink>
          <NavLink
            to="/analysis"
            className={({ isActive }) =>
              `${Styles['tab-link']} ${isActive ? Styles['tab-link-active'] : ''}`
            }
          >
            📊 多空筹码分析
          </NavLink>
          <NavLink
            to="/whales"
            className={({ isActive }) =>
              `${Styles['tab-link']} ${isActive ? Styles['tab-link-active'] : ''}`
            }
          >
            🐋 巨鲸动向
          </NavLink>
          <NavLink
            to="/signals"
            className={({ isActive }) =>
              `${Styles['tab-link']} ${isActive ? Styles['tab-link-active'] : ''}`
            }
          >
            🎯 买卖信号决策
          </NavLink>
        </nav>
      </div>

      {/* 2. 当前活跃币种胶囊栏 + 监测币种快捷增删浮层 */}
      <div className={Styles['symbol-bar']}>
        {symbols.map((sym) => {
          const tk = tickersMap[sym];
          const isCurrent = sym === activeSymbol;
          const chg = tk?.change_24h_pct ?? 0;
          return (
            <button
              key={sym}
              type="button"
              className={`${Styles['symbol-pill']} ${isCurrent ? Styles['symbol-pill-active'] : ''}`}
              onClick={() => setActiveSymbol(sym)}
            >
              <span>{sym.replace('USDT', '')}</span>
              {tk && tk.price > 0 && <span>${formatCryptoPrice(tk.price)}</span>}
              {tk && (
                <span className={chg >= 0 ? Styles['up-text'] : Styles['down-text']}>
                  {chg >= 0 ? '+' : ''}
                  {chg.toFixed(1)}%
                </span>
              )}
            </button>
          );
        })}

        <div className={Styles['ctrl-wrapper']}>
          <button
            type="button"
            className={Styles['ctrl-btn']}
            onClick={() => toggleMenu('SYMBOLS')}
          >
            + 增删币种
          </button>
          {openMenu === 'SYMBOLS' && (
            <div className={Styles['popover-panel']}>
              <div className={Styles['popover-title']}>
                <span>常驻监听币种管理</span>
                <span>共 {symbols.length} 个</span>
              </div>
              <form className={Styles['input-row']} onSubmit={handleAddSymbol}>
                <input
                  type="text"
                  className={Styles['text-input']}
                  placeholder="输入币安交易对，如 DOGEUSDT"
                  value={newSymbolInput}
                  onChange={(e) => setNewSymbolInput(e.target.value)}
                />
                <button type="submit" className={Styles['primary-btn']} disabled={busy}>
                  {busy ? '处理中' : '添加'}
                </button>
              </form>
              {opMessage && <div className={Styles['error-tip']}>{opMessage}</div>}
              <div className={Styles['chip-list']}>
                {symbols.map((s) => (
                  <span key={s} className={Styles['sym-manage-chip']}>
                    <span>{s}</span>
                    {symbols.length > 1 && (
                      <button
                        type="button"
                        className={Styles['del-sym-btn']}
                        title={`停止监听 ${s}`}
                        onClick={() => removeMonitorSymbol(s)}
                      >
                        ✕
                      </button>
                    )}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 3. 右侧全局设置区：提示音与弹窗提醒中心、自定义刷新间隔、7天存储状态 */}
      <div className={Styles['controls-group']}>
        {/* 提醒与音效控制 */}
        <div className={Styles['ctrl-wrapper']}>
          <button type="button" className={Styles['ctrl-btn']} onClick={() => toggleMenu('ALERTS')}>
            <span>{alertPrefs.soundEnabled ? '🔔 提示音:开' : '🔕 提示音:关'}</span>
            {unreadCount > 0 && <span className={Styles['unread-badge']}>{unreadCount}</span>}
          </button>

          {openMenu === 'ALERTS' && (
            <div className={Styles['popover-panel']}>
              <div className={Styles['popover-title']}>
                <span>全局弹窗提醒与买卖音效设置</span>
              </div>
              <label className={Styles['setting-item']}>
                <span>启用买卖与异动声音提醒</span>
                <input
                  type="checkbox"
                  checked={alertPrefs.soundEnabled}
                  onChange={(e) => updateAlertPrefs({ soundEnabled: e.target.checked })}
                />
              </label>
              <label className={Styles['setting-item']}>
                <span>仅 ⭐A级强共振与巨鲸发声</span>
                <input
                  type="checkbox"
                  checked={alertPrefs.onlyGradeASound}
                  onChange={(e) => updateAlertPrefs({ onlyGradeASound: e.target.checked })}
                />
              </label>
              <div className={Styles['sound-test-bar']}>
                <button type="button" className={Styles['mini-btn']} onClick={() => playPreviewSound('buy')}>
                  🔊 试听买音
                </button>
                <button type="button" className={Styles['mini-btn']} onClick={() => playPreviewSound('sell')}>
                  🔊 试听卖音
                </button>
                <button type="button" className={Styles['mini-btn']} onClick={() => playPreviewSound('whale')}>
                  🔊 试听巨鲸
                </button>
              </div>
              <label className={Styles['setting-item']}>
                <span>🐋 巨鲸加减仓全局提醒弹窗</span>
                <input
                  type="checkbox"
                  checked={alertPrefs.whaleToastEnabled}
                  onChange={(e) => updateAlertPrefs({ whaleToastEnabled: e.target.checked })}
                />
              </label>
              <label className={Styles['setting-item']}>
                <span>💥 大额主动买卖全局提醒弹窗</span>
                <input
                  type="checkbox"
                  checked={alertPrefs.largeTradeToastEnabled}
                  onChange={(e) => updateAlertPrefs({ largeTradeToastEnabled: e.target.checked })}
                />
              </label>
              <div className={Styles['setting-item']}>
                <span>{activeSymbol} 大单弹窗阈值 (USDT)</span>
              </div>
              <div className={Styles['input-row']}>
                <input
                  type="number"
                  className={Styles['text-input']}
                  value={thresholdInput}
                  onChange={(e) => setThresholdInput(e.target.value)}
                />
                <button type="button" className={Styles['primary-btn']} onClick={handleSaveThreshold}>
                  保存
                </button>
              </div>
              {opMessage && <div className={Styles['error-tip']}>{opMessage}</div>}
              <div className={Styles['popover-title']}>
                <span>最近提醒历史 ({alertHistory.length})</span>
              </div>
              <div className={Styles['history-list']}>
                {alertHistory.length === 0 ? (
                  <div className={Styles['history-row']}>暂无历史异动提醒记录</div>
                ) : (
                  alertHistory.slice(0, 15).map((h) => (
                    <div key={`${h.id}_${h.timestamp}`} className={Styles['history-row']}>
                      <div>
                        <strong>{h.title}</strong> · {formatTimeHms(h.timestamp)}
                      </div>
                      <div>{h.detail}</div>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>

        {/* 自动刷新时间间隔选择 */}
        <select
          className={Styles['interval-select']}
          aria-label="自动刷新时间间隔"
          value={refreshIntervalMs}
          onChange={(e) => setRefreshIntervalMs(Number(e.target.value) as RefreshIntervalOption)}
        >
          <option value={250}>⏱️ 刷新: 实时流</option>
          <option value={3000}>⏱️ 刷新: 3秒</option>
          <option value={5000}>⏱️ 刷新: 5秒</option>
          <option value={15000}>⏱️ 刷新: 15秒</option>
          <option value={30000}>⏱️ 刷新: 30秒</option>
          <option value={0}>⏱️ 手动刷新</option>
        </select>

        <button
          type="button"
          className={Styles['ctrl-btn']}
          title="立即拉取最新分析数据"
          onClick={triggerManualRefresh}
        >
          ↻ 刷新
        </button>

        {/* 7天滚动存储与采集健康状态 */}
        <div className={Styles['ctrl-wrapper']}>
          <button type="button" className={Styles['ctrl-btn']} onClick={() => toggleMenu('STORAGE')}>
            <span className={`${Styles['status-dot']} ${!isLive ? Styles['status-dot-warn'] : ''}`} />
            <span>7D库: {storage ? `${storage.db_size_mb}MB` : '--'}</span>
          </button>

          {openMenu === 'STORAGE' && (
            <div className={Styles['popover-panel']}>
              <div className={Styles['popover-title']}>
                <span>常驻服务与 7 天滚动数据库状态</span>
              </div>
              <div className={Styles['setting-item']}>
                <span>数据源连接模式</span>
                <span>
                  {systemStatus?.connection_mode === 'LIVE_STREAM'
                    ? `🟢 币安+链上实盘流 (${systemStatus.ws_latency_ms}ms)`
                    : '🟡 本地高保真流模式'}
                </span>
              </div>
              <div className={Styles['setting-item']}>
                <span>滚动保留周期 / 已沉淀跨度</span>
                <span>
                  {storage?.retention_days ?? 7} 天 / 已存 {storage?.collected_days ?? 0} 天
                </span>
              </div>
              <div className={Styles['setting-item']}>
                <span>分价多空桶 / K线记录数</span>
                <span>
                  {storage?.row_counts.price_buckets ?? 0} / {storage?.row_counts.klines ?? 0}
                </span>
              </div>
              <div className={Styles['setting-item']}>
                <span>大单爆仓 / 历史信号记录数</span>
                <span>
                  {storage?.row_counts.significant_trades ?? 0} / {storage?.row_counts.trading_signals ?? 0}
                </span>
              </div>
              <div className={Styles['sound-test-bar']}>
                <button type="button" className={Styles['mini-btn']} disabled={busy} onClick={handlePurge}>
                  🧹 立即清理&gt;7天旧数据
                </button>
                <button type="button" className={Styles['mini-btn']} disabled={busy} onClick={handleBackfill}>
                  📥 手动回填近期缺口
                </button>
              </div>
              {opMessage && <div className={Styles['error-tip']}>{opMessage}</div>}
            </div>
          )}
        </div>
      </div>
    </header>
  );
};
