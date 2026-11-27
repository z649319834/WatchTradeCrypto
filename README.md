# WatchTradeCrypto · 加密货币多空筹码与高准确率买卖点监控系统

一套面向本地常驻运行的 **“币安现货+永续合约双流采集 + Hyperliquid 链上实名巨鲸交叉验证 + 7天周期滚动存储 + 盘口防欺诈与算法指纹识别 + 长短线四维共振决策”** 全栈看盘系统。

---

## 一、 核心能力概览

1. **常驻后台监听 & 7天滚动存储**：
   - 后台自动维护币安永续合约（`@aggTrade`、`@forceOrder`、`@depth20`、多周期K线）与现货成交流，同步轮询 Hyperliquid 链上实名巨鲸持仓；
   - 启动或新增币种时自动通过 REST 回填近 7 天历史数据，开箱即看；
   - 本地 SQLite 开启 `WAL` 高并发模式，后台每小时自动清除超过 **7 天** 的过期数据并回收空间。
2. **四大业务功能路由页面（`React 18 + React Router v6 + TypeScript + Less CSS Modules`）**：
   - `🌊 交易流水监控 (/trade-flow)`：现货/合约分流过滤、50ms 聚簇还原巨鲸大单、强平爆仓流水、现价 ±3% 盘口防欺诈真假墙（Anti-Spoofing / 冰山单）及 TWAP 机构拆单 / 庄家对倒排雷雷达。
   - `📊 多空筹码分析 (/analysis)`：一键切换 **长线（天级·7天全量筹码）** 与 **短线（分钟级·日内活跃筹码）**，联动展示 K 线、现货 vs 合约双 CVD 背离副图、高精度分价位做空（左红）/做多（右绿）双向柱状图、70% 价值区（`VAH/POC/VAL`）与链上实名巨鲸成本印证。
   - `🐋 巨鲸动向监控 (/whales)`：实名巨鲸与高胜率聪明钱持仓排行榜（开仓均价、强平价、未实现浮盈亏）与实时加减仓异动时间轴。
   - `🎯 买卖信号决策 (/signals)`：当前币种长线（天级）vs 短线（分钟级）双并列作战决策卡（明确给出建仓价格带、ATR 动态失效止损价、TP1/TP2 止盈目标与盈亏比 `R:R`）+ 点击展开四维 100 分白盒推演明细的信号总表。
3. **全能顶栏与全局实时通知提醒框**：
   - 顶栏随时动态增删监测币种、开关 Web Audio 差异化买卖/巨鲸提示音（支持试听）、调整自动刷新时间间隔（`实时流 / 3s / 5s / 15s / 30s / 手动`）；
   - 一旦发生**巨鲸加减仓异动**或**超阈值大额主动买卖扫盘**，无论停留在哪个页面，右上角立即弹出防刷屏全局通知提醒框，点击一键定位详情。

---

## 二、 快速启动指南

### 方式一：本地一键启动脚本（推荐）

项目根目录内置 [start.sh](file:///Users/zhongchengzuo/me/Learn/WatchTradeCrypto/start.sh)，会自动探测 Node/Python 环境、创建隔离虚拟环境 `.venv`、按需增量同步前后端依赖并同时拉起服务：

```bash
# 前台一键启动后端与前端（按 Ctrl+C 同时优雅退出，无残留进程）
./start.sh

# 前台一键启动并自动打开浏览器看盘页
./start.sh --open

# 后台常驻守护模式运行（关闭终端仍持续监听 7 天滚动流水，日志存于 logs/）
./start.sh --daemon

# 查看常驻状态 / 一键停止后台服务
./start.sh --status
./start.sh --stop
```

### 方式二：手动分步启动

#### 1. 启动 Python 常驻采集与分析后端

```bash
pip3 install -r requirements.txt
python3 -m backend.main
```

#### 2. 启动 React 前端交互终端

```bash
cd frontend
npm install
npm run dev
```

浏览器打开 `http://localhost:5173` 即可进入终端界面。

---

## 三、 核心 REST & WebSocket 接口说明

| 接口路径 | 方法 | 用途说明 |
| :--- | :--- | :--- |
| `/ws/stream` | `WS` | 实时推送 `trade_tick`、`large_trade_alert`、`whale_delta_alert`、`signal_alert` |
| `/api/system/status` | `GET` | 查询监控币种列表、实时现价、大单阈值、连接模式与 7 天 SQLite 存储体积统计 |
| `/api/symbols/add` | `POST` | 动态新增常驻监控交易对（请求体：`{"symbol": "DOGEUSDT"}`） |
| `/api/symbols/{symbol}` | `DELETE` | 动态移除指定监控交易对 |
| `/api/settings/threshold` | `POST` | 调整指定币种的大额主动买卖全局弹窗阈值（USDT） |
| `/api/flow/{symbol}` | `GET` | 获取交易流水监控页聚合数据（支持按市场、大单、强平、最小金额筛选） |
| `/api/analysis/{symbol}` | `GET` | 获取分价位做多/做空合约分布、70% 价值区、K线与双 CVD 背离数据（`horizon=LONG_TERM\|SHORT_TERM`） |
| `/api/whales` | `GET` | 获取实名巨鲸持仓榜单与实时加减仓异动时间轴 |
| `/api/signals/dashboard` | `GET` | 获取当前币种长线（天级）与短线（分钟级）双作战决策卡及历史分级信号列表 |
