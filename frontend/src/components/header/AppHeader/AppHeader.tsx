/**
 * 全局紧凑单行顶栏组件 (AppHeader)
 * 设计优化：
 * 1. 顶栏精简为紧凑单行 (46px)，仅保留核心路由切换、当前观察币种胶囊及快捷静音/弹窗/刷新小图标，最大化让出看盘图表视野；
 * 2. 将增删币种、自动刷新间隔、主数据源选源、7天存储管理、通知提示框总开关与 8 类差异化交易提示音试听统一收拢进右侧【⚙️ 控制面板】折叠浮层中。
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { NavLink } from 'react-router-dom';
import { useGlobalAlerts } from '../../../context/GlobalAlertContext';
import { useGlobalSettings } from '../../../context/GlobalSettingsContext';
import type { SoundToneType } from '../../../hooks/useTradeSoundAlert';
import { apiClient } from '../../../services/apiClient';
import type {
  PreferredExchangeOption,
  PriceChangeBasis,
  RefreshIntervalOption,
} from '../../../types/market';
import { formatCryptoPrice, formatTimeHms } from '../../../utils/formatters';
import Styles from './AppHeader.module.less';

type DrawerTabType = 'ALERTS' | 'SOURCE' | 'SYMBOLS';

const SOUND_PREVIEW_ITEMS: Array<{ tone: SoundToneType; label: string; hint: string }> = [
  { tone: 'futures_buy', label: '🔴 合约主买', hint: '升调三连琶音' },
  { tone: 'futures_sell', label: '🟢 合约砸卖', hint: '俯冲锯齿警示' },
  { tone: 'spot_buy', label: '🪙 现货买入', hint: '清脆双频金铃' },
  { tone: 'spot_sell', label: '📉 现货卖出', hint: '双木槌顿挫音' },
  { tone: 'liquidation', label: '💥 强平爆仓', hint: '三脉冲雷达警报' },
  { tone: 'whale', label: '🐋 巨鲸调仓', hint: '深海声呐回波' },
  { tone: 'signal_long', label: '⭐ 做多信号', hint: '大调上行号角' },
  { tone: 'signal_short', label: '🎯 做空信号', hint: '小调下行号角' },
];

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

  const {
    alertHistory,
    unreadCount,
    markAllRead,
    clearAllToasts,
    playPreviewSound,
    wsConnected,
  } = useGlobalAlerts();

  const [panelOpen, setPanelOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<DrawerTabType>('ALERTS');
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [newSymbolInput, setNewSymbolInput] = useState('');
  const [thresholdInput, setThresholdInput] = useState('');
  const [opMessage, setOpMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const headerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const curThresh = thresholdsMap[activeSymbol] ?? thresholdsMap.default ?? 50000;
    setThresholdInput(String(curThresh));
  }, [activeSymbol, thresholdsMap]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (headerRef.current && !headerRef.current.contains(e.target as Node)) {
        setPanelOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const openPanelOnTab = (tab: DrawerTabType) => {
    setOpMessage('');
    if (tab === 'ALERTS') {
      markAllRead();
    }
    if (panelOpen && activeTab === tab) {
      setPanelOpen(false);
    } else {
      setActiveTab(tab);
      setPanelOpen(true);
    }
  };

  // 顶栏最多直接展示 3 个币种胶囊（确保激活币种始终可见），超出部分折叠进币种面板
  const visibleSymbols = useMemo(() => {
    if (symbols.length <= 3) return symbols;
    const top3 = symbols.slice(0, 3);
    if (top3.includes(activeSymbol)) return top3;
    return [symbols[0], symbols[1], activeSymbol];
  }, [symbols, activeSymbol]);

  const hiddenSymbolCount = Math.max(0, symbols.length - visibleSymbols.length);

  const handleAddSymbol = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSymbolInput.trim() || busy) return;
    setBusy(true);
    setOpMessage('');
    try {
      await addMonitorSymbol(newSymbolInput.trim());
      setNewSymbolInput('');
      setOpMessage('✅ 已添加并完成近 7 天真实行情回填');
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
      setOpMessage(`✅ 已更新 ${activeSymbol} 大单阈值为 $${num.toLocaleString()}`);
    } finally {
      setBusy(false);
    }
  };

  const handlePurge = async () => {
    setBusy(true);
    try {
      await apiClient.purgeExpiredStorage();
      await refreshSystemStatus();
      setOpMessage('✅ 已完成 7 天滚动过期清理与空间回收');
    } finally {
      setBusy(false);
    }
  };

  const handleBackfill = async () => {
    setBusy(true);
    try {
      await apiClient.backfillStorage();
      await refreshSystemStatus();
      setOpMessage('✅ 已重新同步全币种近期真实 K 线与筹码');
    } finally {
      setBusy(false);
    }
  };

  const handleExchangeChange = async (mode: PreferredExchangeOption) => {
    setBusy(true);
    setOpMessage('');
    try {
      const res = await apiClient.switchPreferredExchange(mode);
      await refreshSystemStatus();
      setOpMessage(`✅ 已切换选源策略，当前主源: ${res.activePrimary.toUpperCase()}`);
    } catch (err) {
      setOpMessage(err instanceof Error ? err.message : '切换数据源失败');
    } finally {
      setBusy(false);
    }
  };

  const storage = systemStatus?.storage;
  const isLive = systemStatus?.connection_mode === 'LIVE_STREAM' && wsConnected;
  const volPct = Math.round((alertPrefs.soundVolume ?? 0.85) * 100);

  return (
    <header ref={headerRef} className={Styles['app-header-root']}>
      {/* 1. 左侧：紧凑品牌标识 + 四大功能路由 */}
      <div className={Styles['brand-and-tabs']}>
        <div className={Styles['brand-box']}>
          <span className={Styles['brand-dot']} />
          <span className={Styles['brand-text']}>WatchTrade</span>
        </div>

        <nav className={Styles['nav-tabs']}>
          <NavLink
            to="/trade-flow"
            className={({ isActive }) =>
              `${Styles['tab-link']} ${isActive ? Styles['tab-link-active'] : ''}`
            }
          >
            🌊 流水
          </NavLink>
          <NavLink
            to="/analysis"
            className={({ isActive }) =>
              `${Styles['tab-link']} ${isActive ? Styles['tab-link-active'] : ''}`
            }
          >
            📊 筹码分析
          </NavLink>
          <NavLink
            to="/whales"
            className={({ isActive }) =>
              `${Styles['tab-link']} ${isActive ? Styles['tab-link-active'] : ''}`
            }
          >
            🐋 巨鲸
          </NavLink>
          <NavLink
            to="/signals"
            className={({ isActive }) =>
              `${Styles['tab-link']} ${isActive ? Styles['tab-link-active'] : ''}`
            }
          >
            🎯 信号决策
          </NavLink>
        </nav>
      </div>

      {/* 2. 中部：精简币种快速胶囊栏（超出自动收拢） */}
      <div className={Styles['symbol-bar']}>
        {visibleSymbols.map((sym) => {
          const tk = tickersMap[sym];
          const isCurrent = sym === activeSymbol;
          const useRolling = alertPrefs.changeBasis === 'ROLLING24H';
          const chg = useRolling
            ? (tk?.change_rolling_24h_pct ?? tk?.change_24h_pct ?? 0)
            : (tk?.change_24h_pct ?? 0);
          const openTip =
            tk?.open_utc8_price && tk.open_utc8_price > 0
              ? `北京时间今日 00:00 开盘价: $${formatCryptoPrice(tk.open_utc8_price)}`
              : '实时行情 (UTC+8)';
          return (
            <button
              key={sym}
              type="button"
              title={openTip}
              className={`${Styles['symbol-pill']} ${isCurrent ? Styles['symbol-pill-active'] : ''}`}
              onClick={() => setActiveSymbol(sym)}
            >
              <span className={Styles['sym-name']}>{sym.replace('USDT', '')}</span>
              {tk && tk.price > 0 && <span>${formatCryptoPrice(tk.price)}</span>}
              {tk && (
                <span className={chg >= 0 ? Styles['up-text'] : Styles['down-text']}>
                  {chg >= 0 ? '+' : ''}
                  {chg.toFixed(2)}%
                </span>
              )}
            </button>
          );
        })}

        <button
          type="button"
          className={Styles['more-sym-btn']}
          title="管理或切换更多监测币种"
          onClick={() => openPanelOnTab('SYMBOLS')}
        >
          {hiddenSymbolCount > 0 ? `+${hiddenSymbolCount} 币种` : '+'}
        </button>
      </div>

      {/* 3. 右侧：紧凑快捷图标组 + 统一折叠控制面板入口 */}
      <div className={Styles['controls-group']}>
        <div className={Styles['quick-icon-group']}>
          <button
            type="button"
            className={`${Styles['icon-btn']} ${!alertPrefs.toastEnabled ? Styles['icon-btn-muted'] : ''}`}
            title={
              alertPrefs.toastEnabled
                ? '顶部滚动播报栏：已开启（点击隐藏）'
                : '顶部滚动播报栏：已隐藏（点击开启）'
            }
            onClick={() => updateAlertPrefs({ toastEnabled: !alertPrefs.toastEnabled })}
          >
            {alertPrefs.toastEnabled ? '📢' : '🚫'}
          </button>

          <button
            type="button"
            className={`${Styles['icon-btn']} ${!alertPrefs.soundEnabled ? Styles['icon-btn-muted'] : ''}`}
            title={alertPrefs.soundEnabled ? `买卖提示音：已开启 (${volPct}%)` : '买卖提示音：已静音'}
            onClick={() => updateAlertPrefs({ soundEnabled: !alertPrefs.soundEnabled })}
          >
            {alertPrefs.soundEnabled ? '🔊' : '🔇'}
          </button>

          <button
            type="button"
            className={Styles['icon-btn']}
            title="立即刷新当前页面分析数据"
            onClick={triggerManualRefresh}
          >
            ↻
          </button>
        </div>

        <div className={Styles['ctrl-wrapper']}>
          <button
            type="button"
            className={`${Styles['drawer-trigger-btn']} ${panelOpen ? Styles['drawer-trigger-active'] : ''}`}
            onClick={() => {
              if (!panelOpen) markAllRead();
              setOpMessage('');
              setPanelOpen((v) => !v);
            }}
          >
            <span className={`${Styles['status-dot']} ${!isLive ? Styles['status-dot-warn'] : ''}`} />
            <span>⚙️ 控制面板</span>
            {unreadCount > 0 && <span className={Styles['unread-badge']}>{unreadCount}</span>}
            <span className={Styles['caret']}>{panelOpen ? '▴' : '▾'}</span>
          </button>

          {panelOpen && (
            <div className={Styles['popover-panel']}>
              {/* 折叠面板顶部分组切换栏 */}
              <div className={Styles['drawer-tabs']}>
                <button
                  type="button"
                  className={`${Styles['drawer-tab']} ${activeTab === 'ALERTS' ? Styles['drawer-tab-active'] : ''}`}
                  onClick={() => {
                    setOpMessage('');
                    markAllRead();
                    setActiveTab('ALERTS');
                  }}
                >
                  🔔 通知与音效
                </button>
                <button
                  type="button"
                  className={`${Styles['drawer-tab']} ${activeTab === 'SOURCE' ? Styles['drawer-tab-active'] : ''}`}
                  onClick={() => {
                    setOpMessage('');
                    setActiveTab('SOURCE');
                  }}
                >
                  📡 刷新与数据源
                </button>
                <button
                  type="button"
                  className={`${Styles['drawer-tab']} ${activeTab === 'SYMBOLS' ? Styles['drawer-tab-active'] : ''}`}
                  onClick={() => {
                    setOpMessage('');
                    setActiveTab('SYMBOLS');
                  }}
                >
                  🪙 币种与存储
                </button>
              </div>

              {opMessage && <div className={Styles['op-feedback']}>{opMessage}</div>}

              {/* 分组 1：通知提示框开关 & 高辨识度分类提示音 */}
              {activeTab === 'ALERTS' && (
                <div className={Styles['tab-body']}>
                  <div className={Styles['section-card']}>
                    <div className={Styles['section-header-row']}>
                      <div>
                        <div className={Styles['section-title']}>📢 顶部实时异动播报栏</div>
                        <div className={Styles['section-desc']}>
                          导航栏下方静态置顶展示最新异动，超出自动替换旧数据，无异动留空
                        </div>
                      </div>
                      <label className={Styles['switch-toggle']}>
                        <input
                          type="checkbox"
                          checked={alertPrefs.toastEnabled}
                          onChange={(e) => updateAlertPrefs({ toastEnabled: e.target.checked })}
                        />
                        <span className={Styles['switch-slider']} />
                      </label>
                    </div>

                    {alertPrefs.toastEnabled && (
                      <div className={Styles['sub-toggles']}>
                        <label className={Styles['setting-item']}>
                          <span>💥 播报大额主动买卖 / 强平爆仓</span>
                          <input
                            type="checkbox"
                            checked={alertPrefs.largeTradeToastEnabled}
                            onChange={(e) =>
                              updateAlertPrefs({ largeTradeToastEnabled: e.target.checked })
                            }
                          />
                        </label>
                        <label className={Styles['setting-item']}>
                          <span>🐋 播报链上实名巨鲸调仓</span>
                          <input
                            type="checkbox"
                            checked={alertPrefs.whaleToastEnabled}
                            onChange={(e) =>
                              updateAlertPrefs({ whaleToastEnabled: e.target.checked })
                            }
                          />
                        </label>
                        <label className={Styles['setting-item']}>
                          <span>⭐ 播报长短线四维共振信号</span>
                          <input
                            type="checkbox"
                            checked={alertPrefs.signalToastEnabled}
                            onChange={(e) =>
                              updateAlertPrefs({ signalToastEnabled: e.target.checked })
                            }
                          />
                        </label>
                      </div>
                    )}
                  </div>

                  <div className={Styles['section-card']}>
                    <div className={Styles['section-header-row']}>
                      <div>
                        <div className={Styles['section-title']}>🔊 交易分类合成提示音</div>
                        <div className={Styles['section-desc']}>
                          不同交易类型采用独立音色与升降调旋律
                        </div>
                      </div>
                      <label className={Styles['switch-toggle']}>
                        <input
                          type="checkbox"
                          checked={alertPrefs.soundEnabled}
                          onChange={(e) => updateAlertPrefs({ soundEnabled: e.target.checked })}
                        />
                        <span className={Styles['switch-slider']} />
                      </label>
                    </div>

                    <div className={Styles['volume-row']}>
                      <span>提示音增益音量 ({volPct}%)</span>
                      <input
                        type="range"
                        min={15}
                        max={100}
                        step={5}
                        value={volPct}
                        className={Styles['volume-slider']}
                        onChange={(e) =>
                          updateAlertPrefs({ soundVolume: Number(e.target.value) / 100 })
                        }
                      />
                    </div>

                    <label className={Styles['setting-item']}>
                      <span>仅 ⭐A级强共振 / 巨鲸 / 爆仓发声</span>
                      <input
                        type="checkbox"
                        checked={alertPrefs.onlyGradeASound}
                        onChange={(e) =>
                          updateAlertPrefs({ onlyGradeASound: e.target.checked })
                        }
                      />
                    </label>

                    <div className={Styles['sound-grid-label']}>点击试听并区分 8 类交易音效：</div>
                    <div className={Styles['sound-grid']}>
                      {SOUND_PREVIEW_ITEMS.map((item) => (
                        <button
                          key={item.tone}
                          type="button"
                          className={Styles['sound-chip-btn']}
                          onClick={() => playPreviewSound(item.tone)}
                        >
                          <span className={Styles['sound-chip-title']}>{item.label}</span>
                          <span className={Styles['sound-chip-hint']}>{item.hint}</span>
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 可折叠的历史提醒记录 */}
                  <div className={Styles['section-card']}>
                    <div
                      className={Styles['collapsible-head']}
                      onClick={() => setHistoryExpanded((v) => !v)}
                    >
                      <span>📋 最近异动提醒记录 ({alertHistory.length})</span>
                      <span>{historyExpanded ? '收起 ▴' : '展开 ▾'}</span>
                    </div>
                    {historyExpanded && (
                      <div className={Styles['history-list']}>
                        {alertHistory.length > 0 && (
                          <button
                            type="button"
                            className={Styles['mini-btn']}
                            onClick={clearAllToasts}
                          >
                            清空当前屏幕浮窗
                          </button>
                        )}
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
                    )}
                  </div>
                </div>
              )}

              {/* 分组 2：刷新频率、大单阈值 & 实盘数据源控制 */}
              {activeTab === 'SOURCE' && (
                <div className={Styles['tab-body']}>
                  <div className={Styles['section-card']}>
                    <div className={Styles['section-title']}>📡 实时行情源与刷新策略</div>
                    <div className={Styles['setting-item']}>
                      <span>当前连接状态</span>
                      <span className={Styles['source-tag']}>
                        {systemStatus?.connection_mode === 'LIVE_STREAM'
                          ? `🟢 ${systemStatus.active_source_label || '实盘流'} (${systemStatus.ws_latency_ms}ms)`
                          : '🟡 实盘重连同步中...'}
                      </span>
                    </div>

                    <div className={Styles['setting-item']}>
                      <span>异常自愈守护</span>
                      <span className={Styles['source-tag']}>
                        {systemStatus?.fault_guard?.supervised
                          ? `🛡️ 已激活 (自启 ${systemStatus.fault_guard.restart_count} 次 · 隔离 ${systemStatus.fault_guard.absorbed_faults} 次)`
                          : '🛡️ 进程内异常隔离中'}
                      </span>
                    </div>

                    <div className={Styles['setting-item']}>
                      <span>主交易所选源模式</span>
                      <select
                        className={Styles['panel-select']}
                        disabled={busy}
                        value={systemStatus?.preferred_exchange || 'auto'}
                        onChange={(e) =>
                          handleExchangeChange(e.target.value as PreferredExchangeOption)
                        }
                      >
                        <option value="auto">智能优选 (Auto)</option>
                        <option value="okx">锁定 OKX 欧易</option>
                        <option value="binance">锁定 Binance 币安</option>
                        <option value="bitget">锁定 Bitget</option>
                      </select>
                    </div>

                    <div className={Styles['setting-item']}>
                      <span>涨跌幅统计基准</span>
                      <select
                        className={Styles['panel-select']}
                        value={alertPrefs.changeBasis || 'UTC8'}
                        onChange={(e) =>
                          updateAlertPrefs({ changeBasis: e.target.value as PriceChangeBasis })
                        }
                      >
                        <option value="UTC8">北京时间 00:00 开盘 (UTC+8)</option>
                        <option value="ROLLING24H">滚动 24 小时前价格</option>
                      </select>
                    </div>

                    <div className={Styles['setting-item']}>
                      <span>页面自动刷新间隔</span>
                      <select
                        className={Styles['panel-select']}
                        value={refreshIntervalMs}
                        onChange={(e) =>
                          setRefreshIntervalMs(Number(e.target.value) as RefreshIntervalOption)
                        }
                      >
                        <option value={250}>实时流 (250ms)</option>
                        <option value={3000}>每 3 秒</option>
                        <option value={5000}>每 5 秒</option>
                        <option value={15000}>每 15 秒</option>
                        <option value={30000}>每 30 秒</option>
                        <option value={0}>手动刷新</option>
                      </select>
                    </div>
                  </div>

                  <div className={Styles['section-card']}>
                    <div className={Styles['section-title']}>
                      💥 {activeSymbol} 大单异动触发阈值 (USDT)
                    </div>
                    <div className={Styles['section-desc']}>
                      单笔 50ms 聚簇成交达到该金额时触发大单提醒与专属音效
                    </div>
                    <div className={Styles['input-row']}>
                      <input
                        type="number"
                        className={Styles['text-input']}
                        value={thresholdInput}
                        onChange={(e) => setThresholdInput(e.target.value)}
                      />
                      <button
                        type="button"
                        className={Styles['primary-btn']}
                        disabled={busy}
                        onClick={handleSaveThreshold}
                      >
                        保存阈值
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* 分组 3：常驻监听币种管理 & 7天 SQLite 数据库维护 */}
              {activeTab === 'SYMBOLS' && (
                <div className={Styles['tab-body']}>
                  <div className={Styles['section-card']}>
                    <div className={Styles['section-header-row']}>
                      <span className={Styles['section-title']}>🪙 常驻监听币种管理</span>
                      <span className={Styles['muted-count']}>共 {symbols.length} 个</span>
                    </div>
                    <form className={Styles['input-row']} onSubmit={handleAddSymbol}>
                      <input
                        type="text"
                        className={Styles['text-input']}
                        placeholder="输入如 SOLUSDT、DOGE、PEPE"
                        value={newSymbolInput}
                        onChange={(e) => setNewSymbolInput(e.target.value)}
                      />
                      <button type="submit" className={Styles['primary-btn']} disabled={busy}>
                        {busy ? '同步中' : '添加'}
                      </button>
                    </form>

                    <div className={Styles['chip-list']}>
                      {symbols.map((s) => {
                        const tk = tickersMap[s];
                        const isCur = s === activeSymbol;
                        return (
                          <div
                            key={s}
                            className={`${Styles['sym-manage-chip']} ${isCur ? Styles['sym-manage-active'] : ''}`}
                            onClick={() => setActiveSymbol(s)}
                          >
                            <span>{s}</span>
                            {tk && tk.price > 0 && (
                              <span className={Styles['chip-price']}>
                                ${formatCryptoPrice(tk.price)}
                              </span>
                            )}
                            {symbols.length > 1 && (
                              <button
                                type="button"
                                className={Styles['del-sym-btn']}
                                title={`移除 ${s}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  removeMonitorSymbol(s);
                                }}
                              >
                                ✕
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  <div className={Styles['section-card']}>
                    <div className={Styles['section-header-row']}>
                      <span className={Styles['section-title']}>💾 7天滚动 SQLite 存储</span>
                      <span className={Styles['muted-count']}>
                        {storage ? `${storage.db_size_mb} MB` : '--'}
                      </span>
                    </div>
                    <div className={Styles['setting-item']}>
                      <span>保留周期 / 已沉淀跨度</span>
                      <span>
                        {storage?.retention_days ?? 7} 天 / {storage?.collected_days ?? 0} 天
                      </span>
                    </div>
                    <div className={Styles['setting-item']}>
                      <span>分价筹码桶 / K线记录</span>
                      <span>
                        {storage?.row_counts.price_buckets ?? 0} / {storage?.row_counts.klines ?? 0}
                      </span>
                    </div>
                    <div className={Styles['setting-item']}>
                      <span>大单爆仓 / 历史信号</span>
                      <span>
                        {storage?.row_counts.significant_trades ?? 0} /{' '}
                        {storage?.row_counts.trading_signals ?? 0}
                      </span>
                    </div>
                    <div className={Styles['action-btn-row']}>
                      <button
                        type="button"
                        className={Styles['mini-btn']}
                        disabled={busy}
                        onClick={handlePurge}
                      >
                        🧹 清理&gt;7天旧数据
                      </button>
                      <button
                        type="button"
                        className={Styles['mini-btn']}
                        disabled={busy}
                        onClick={handleBackfill}
                      >
                        📥 重新回填7天行情
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </header>
  );
};
