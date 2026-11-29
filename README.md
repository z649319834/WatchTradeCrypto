# WatchTradeCrypto · 加密货币多空筹码与高准确率买卖点监控系统

一套全栈采用 **Node.js 20+ + TypeScript + Fastify + SQLite (WAL) + React 18** 构建的本地常驻实盘看盘与量化决策终端：**“多交易所实盘智能选源（Binance / OKX / Bitget 自动容灾）+ Hyperliquid 链上实名巨鲸交叉验证 + 7天周期滚动存储 + 盘口防欺诈与算法指纹识别 + v2.1 多周期趋势门控共振决策 + 全栈异常崩溃秒级自愈守护”**。

---

## 一、 核心能力概览

1. **多源实盘智能路由 & 100% 零假数据保障**
   - 启动时通过健康探针按 `Binance ➔ OKX ➔ Bitget` 优先级自动锁定**唯一最优主源**（支持在顶栏控制面板或 `config/config.yaml` 手动锁定指定交易所，支持 HTTP/HTTPS 代理），运行期断流超时自动热故障转移；
   - 融合 **Binance Vision** 免限流现货镜像补充原生精确主动买成交额（`taker_buy_quote`），并通过 **PriceOracle** 跨所中位价电子围栏（`> 3%` 偏差自动拦截）过滤异常脏数据；
   - 全局统一锚定 **北京时间（`UTC+8`）**（K 线时间轴、成交流水与今日 `00:00` 开盘涨跌幅），全站常规币种价格与涨跌幅统一保留**小数点后两位**，遵循**红涨绿跌**配色规范（红多 `#f43f5e` / 绿空 `#10b981`）。

2. **v2.1 多周期门控共振信号引擎 & 实盘结果追踪**
   - **拒绝逆势接飞刀**：结合 `EMA20/EMA55` 斜率、Kaufman 效率比（`ER`）与 `RSI(14)` 识别多头/空头/震荡体制，融入拍卖市场理论（AMT）破位转换法则，跌破 `VAL` 空头下行时严禁左侧盲目抄底；
   - **去噪与双向巨鲸印证**：双 CVD 引入成交额归一化失衡门槛（`>= 3.5%`），链上实名巨鲸重仓偏斜执行双向奖惩（顺向加分、逆向对抗扣分），SFP 与反转 K 线严格基于**已收盘 K 线**判定；
   - **右侧硬门控与结果回测**：必须同时满足多空净分差 `>= 12`、顺应主趋势或右侧扳机 `>= 13`、结构盈亏比 `>= 1.5R` 才发出 `A/B` 级信号，并对照后续真实 K 线自动追踪展示 **`🎯 达TP2` / `✅ 达TP1` / `🔴 浮盈` / `🟢 浮亏` / `⏳ 待进场` / `❌ 止损`**。

3. **四大业务看盘路由页面**
   - `🌊 交易流水 (/trade-flow)`：现货/合约分流过滤、支持一键暂停滚屏的 50ms 聚簇大单与强平爆仓表、现价 `±3%` 盘口防欺诈真假墙（Anti-Spoofing / 冰山单）及 TWAP 机构拆单 / 对倒刷量排雷雷达。
   - `📊 筹码分析 (/analysis)`：长线（`7D · 1H`）与短线（`日内 · 5m`）切换，联动展示 K 线主图、现货 vs 合约双 CVD 副图、分价位**空单（左绿）/ 多单（右红）**双向分布图与链上巨鲸持仓成本印证。
   - `🐋 巨鲸监控 (/whales)`：Hyperliquid 链上实名巨鲸与高胜率聪明钱实时持仓榜单（均价、强平价、浮盈亏）与调仓异动时间轴。
   - `🎯 信号决策 (/signals)`：长短线双并列定高防抖动作战决策卡（趋势状态标签、`多:空` 得分对比、建仓带、ATR 止损、`TP1/TP2`）+ 带实盘结果追踪与四维 100 分白盒推演拆解的虚拟滚动信号表。

4. **紧凑顶栏、无缝跑马灯播报 & 三层崩溃自愈守护**
   - `48px` 单行紧凑顶栏 + **`⚙️ 控制面板`** 三分组折叠抽屉，内置 **8 类差异化 Web Audio 合成音效** 与精炼跑马灯播报条（如 `🔴 BTC现货大额买入`）；
   - 内置 `scripts/supervisor.mjs` 全栈守护监管器（崩溃指数退避秒级自启 + 防风暴熔断 + `15s` HTTP 假死看门狗）、后端 `FaultGuard` 分级异常隔离与紧急刷盘、前端 `AppErrorBoundary` 自愈边界。

---

## 二、 快速启动与运维命令（仅需 Node.js 20+）

### 方式一：一键守护启动脚本（推荐）

```bash
# 前台启动全栈服务 + 异常崩溃自动重启守护（按 Ctrl+C 同时安全停止前后端）
npm run start          # 等同于 ./start.sh

# 前台启动并自动在浏览器打开看盘页面
npm run start:open     # 等同于 ./start.sh --open

# 后台常驻自愈守护模式运行（关闭终端仍持续采集，带秒级自启与假死看门狗）
npm run start:daemon   # 等同于 ./start.sh --daemon

# 查看运行状态与异常自愈重启次数统计
npm run status         # 等同于 ./start.sh --status

# 一键安全停止守护器与前后端服务
npm run stop           # 等同于 ./start.sh --stop
```

### 方式二：开发调试与测试命令

```bash
# 运行后端 TypeScript 类型检查与核心算法单元测试
npm run typecheck
npm test

# 生产构建前后端代码
npm run build
```

启动后浏览器访问 `http://localhost:5173` 即可进入实时看盘终端（生产构建后也可直接通过后端单端口 `http://127.0.0.1:8000` 访问）。运行与故障自愈日志位于 `logs/supervisor.log`、`logs/backend.log`、`logs/frontend.log` 及 `logs/crash-events.log`。

---

## 三、 核心 REST & WebSocket 接口说明

| 接口路径 | 方法 | 用途说明 |
| :--- | :--- | :--- |
| `/ws/stream` | `WS` | 实时推送 `trade_tick`、`ticker_update`、`large_trade_alert`、`whale_delta_alert`、`signal_alert` |
| `/api/system/status` | `GET` | 查询监控币种、实时现价、`UTC+8` 涨跌幅、生效主源、7 天存储健康度与 `fault_guard` 自愈统计 |
| `/api/symbols/add` | `POST` | 动态校验真实性并新增常驻监控交易对（请求体：`{"symbol": "SOLUSDT"}`） |
| `/api/symbols/:symbol` | `DELETE` | 动态移除指定监控交易对 |
| `/api/settings/threshold` | `POST` | 调整指定币种的大额主动买卖提醒阈值（USDT） |
| `/api/settings/exchange` | `POST` | 切换首选主交易所策略（`auto \| okx \| binance \| bitget`） |
| `/api/storage/purge` | `POST` | 立即执行一次 `> 7` 天过期历史数据清理与空间回收 |
| `/api/storage/backfill` | `POST` | 手动重新回填全监控币种近 7 天真实 K 线与分价筹码数据 |
| `/api/flow/:symbol` | `GET` | 获取交易流水监控页聚合数据、盘口防欺诈墙与 TWAP/对倒算法指纹 |
| `/api/analysis/:symbol` | `GET` | 获取长/短线分价位多空筹码分布、70% 价值区、K 线与归一化双 CVD 数据 |
| `/api/whales` | `GET` | 获取 Hyperliquid 实名巨鲸持仓榜单、聪明钱偏多度与实时调仓时间轴 |
| `/api/signals/dashboard` | `GET` | 获取当前币种长短线门控共振决策卡及带实盘回测追踪状态的历史信号列表 |
