/**
 * 全局配置加载与动态热更新管理模块 (Node.js + YAML)
 * 支持从 config/config.yaml 读取配置，并在前端顶栏动态增删监控币种、切换首选交易所或调整大单阈值时持久化回磁盘。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import type { PreferredExchangeMode } from '../types/domain.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, '../../../');
export const DEFAULT_CONFIG_PATH = path.join(PROJECT_ROOT, 'config', 'config.yaml');

export interface TrackedWhaleConfig {
  address: string;
  label: string;
  win_rate: number;
}

export interface AppConfig {
  symbols: string[];
  server: {
    host: string;
    port: number;
  };
  storage: {
    db_path: string;
    retention_days: number;
    clean_interval_seconds: number;
    batch_flush_interval_ms: number;
  };
  collector: {
    preferred_exchange: PreferredExchangeMode;
    proxy_url: string;
    binance_futures_ws: string;
    binance_spot_ws: string;
    binance_futures_rest: string;
    binance_spot_rest: string;
    binance_vision_rest: string;
    binance_vision_ws: string;
    okx_rest: string;
    okx_public_ws: string;
    okx_business_ws: string;
    bitget_rest: string;
    bitget_ws: string;
    hyperliquid_info_api: string;
    enable_spot_stream: boolean;
    enable_hyperliquid_whales: boolean;
    cluster_window_ms: number;
    oi_poll_interval_seconds: number;
    whale_poll_interval_seconds: number;
    price_sanity_deviation_pct: number;
  };
  large_trade_thresholds: Record<string, number>;
  whale_tracker: {
    min_position_usd: number;
    min_delta_alert_usd: number;
    tracked_addresses: TrackedWhaleConfig[];
  };
  microstructure: {
    depth_range_pct: number;
    wall_min_multiple: number;
    age_tau_seconds: number;
    spoof_approach_pct: number;
    spoof_pull_ratio: number;
    iceberg_fill_ratio: number;
    target_price_bins: number;
    value_area_pct: number;
  };
  decision: {
    grade_a_threshold: number;
    grade_b_threshold: number;
    cooldown_seconds: number;
    atr_period: number;
    short_stop_atr_mult: number;
    long_stop_atr_mult: number;
  };
}

export function normalizeSymbolInput(raw: string): string {
  const clean = String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[-_/\s]/g, '')
    .replace(/SWAP$/i, '')
    .replace(/PERP$/i, '');

  if (!clean || !/^[A-Z0-9]{2,20}$/.test(clean)) {
    return '';
  }
  if (!clean.endsWith('USDT') && clean.length <= 12) {
    return `${clean}USDT`;
  }
  return clean;
}

export class ConfigManager {
  private readonly configPath: string;
  private data: AppConfig;

  constructor(configPath: string = DEFAULT_CONFIG_PATH) {
    this.configPath = configPath;
    this.data = this.buildDefaultConfig();
    this.reload();
  }

  private buildDefaultConfig(): AppConfig {
    return {
      symbols: ['BTCUSDT', 'ETHUSDT'],
      server: { host: '0.0.0.0', port: 8000 },
      storage: {
        db_path: 'data/crypto_monitor.db',
        retention_days: 7,
        clean_interval_seconds: 3600,
        batch_flush_interval_ms: 1000,
      },
      collector: {
        preferred_exchange: 'auto',
        proxy_url: '',
        binance_futures_ws: 'wss://fstream.binance.com/stream',
        binance_spot_ws: 'wss://stream.binance.com:9443/stream',
        binance_futures_rest: 'https://fapi.binance.com',
        binance_spot_rest: 'https://api.binance.com',
        binance_vision_rest: 'https://data-api.binance.vision',
        binance_vision_ws: 'wss://data-stream.binance.vision/stream',
        okx_rest: 'https://www.okx.com',
        okx_public_ws: 'wss://ws.okx.com:8443/ws/v5/public',
        okx_business_ws: 'wss://ws.okx.com:8443/ws/v5/business',
        bitget_rest: 'https://api.bitget.com',
        bitget_ws: 'wss://ws.bitget.com/v2/ws/public',
        hyperliquid_info_api: 'https://api.hyperliquid.xyz/info',
        enable_spot_stream: true,
        enable_hyperliquid_whales: true,
        cluster_window_ms: 50,
        oi_poll_interval_seconds: 25,
        whale_poll_interval_seconds: 40,
        price_sanity_deviation_pct: 3.0,
      },
      large_trade_thresholds: {
        default: 50000,
        BTCUSDT: 150000,
        ETHUSDT: 80000,
        SOLUSDT: 40000,
        BNBUSDT: 40000,
      },
      whale_tracker: {
        min_position_usd: 250000,
        min_delta_alert_usd: 100000,
        tracked_addresses: [],
      },
      microstructure: {
        depth_range_pct: 0.03,
        wall_min_multiple: 3.5,
        age_tau_seconds: 90,
        spoof_approach_pct: 0.0018,
        spoof_pull_ratio: 0.8,
        iceberg_fill_ratio: 1.5,
        target_price_bins: 60,
        value_area_pct: 0.7,
      },
      decision: {
        grade_a_threshold: 80,
        grade_b_threshold: 65,
        cooldown_seconds: 300,
        atr_period: 14,
        short_stop_atr_mult: 1.2,
        long_stop_atr_mult: 1.8,
      },
    };
  }

  public reload(): AppConfig {
    const defaults = this.buildDefaultConfig();
    if (!fs.existsSync(this.configPath)) {
      this.data = defaults;
      return this.data;
    }

    try {
      const rawText = fs.readFileSync(this.configPath, 'utf-8');
      const parsed = (YAML.parse(rawText) || {}) as Partial<AppConfig>;
      const rawSymbols = Array.isArray(parsed.symbols) ? parsed.symbols : defaults.symbols;
      const seen = new Set<string>();
      const normalizedSymbols: string[] = [];
      for (const s of rawSymbols) {
        const clean = normalizeSymbolInput(s);
        if (clean && !seen.has(clean)) {
          seen.add(clean);
          normalizedSymbols.push(clean);
        }
      }

      this.data = {
        symbols: normalizedSymbols.length > 0 ? normalizedSymbols : defaults.symbols,
        server: { ...defaults.server, ...(parsed.server || {}) },
        storage: { ...defaults.storage, ...(parsed.storage || {}) },
        collector: { ...defaults.collector, ...(parsed.collector || {}) },
        large_trade_thresholds: {
          ...defaults.large_trade_thresholds,
          ...(parsed.large_trade_thresholds || {}),
        },
        whale_tracker: {
          ...defaults.whale_tracker,
          ...(parsed.whale_tracker || {}),
          tracked_addresses: Array.isArray(parsed.whale_tracker?.tracked_addresses)
            ? parsed.whale_tracker!.tracked_addresses
            : defaults.whale_tracker.tracked_addresses,
        },
        microstructure: { ...defaults.microstructure, ...(parsed.microstructure || {}) },
        decision: { ...defaults.decision, ...(parsed.decision || {}) },
      };
    } catch {
      this.data = defaults;
    }
    return this.data;
  }

  public getConfig(): AppConfig {
    return this.data;
  }

  public getSymbols(): string[] {
    return [...this.data.symbols];
  }

  public addSymbol(rawSymbol: string): { symbols: string[]; normalized: string } {
    const clean = normalizeSymbolInput(rawSymbol);
    if (!clean) {
      throw new Error('无效的交易对格式，请输入如 BTCUSDT、SOLUSDT 或 DOGE 格式');
    }
    if (!this.data.symbols.includes(clean)) {
      this.data.symbols.push(clean);
      this.persist();
    }
    return { symbols: [...this.data.symbols], normalized: clean };
  }

  public removeSymbol(symbol: string): string[] {
    const clean = normalizeSymbolInput(symbol);
    if (this.data.symbols.length <= 1) {
      return [...this.data.symbols];
    }
    const idx = this.data.symbols.indexOf(clean);
    if (idx >= 0) {
      this.data.symbols.splice(idx, 1);
      this.persist();
    }
    return [...this.data.symbols];
  }

  public getLargeTradeThreshold(symbol: string): number {
    const key = String(symbol || '').toUpperCase();
    const map = this.data.large_trade_thresholds;
    return Number(map[key] ?? map.default ?? 50000);
  }

  public updateLargeTradeThreshold(symbol: string, thresholdUsdt: number): number {
    const safeVal = Math.max(1000, Number(thresholdUsdt) || 50000);
    const key = symbol && symbol.toLowerCase() !== 'default' ? symbol.toUpperCase() : 'default';
    this.data.large_trade_thresholds[key] = safeVal;
    this.persist();
    return safeVal;
  }

  public getPreferredExchange(): PreferredExchangeMode {
    const mode = String(this.data.collector.preferred_exchange || 'auto').toLowerCase();
    if (mode === 'binance' || mode === 'okx' || mode === 'bitget') {
      return mode;
    }
    return 'auto';
  }

  public setPreferredExchange(mode: PreferredExchangeMode): PreferredExchangeMode {
    this.data.collector.preferred_exchange = mode;
    this.persist();
    return mode;
  }

  public getProxyUrl(): string {
    const configured = String(this.data.collector.proxy_url || '').trim();
    if (configured) return configured;
    return (
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      ''
    ).trim();
  }

  public getDbPath(): string {
    const rel = this.data.storage.db_path || 'data/crypto_monitor.db';
    const full = path.isAbsolute(rel) ? rel : path.join(PROJECT_ROOT, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    return full;
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
      const yamlStr = YAML.stringify(this.data);
      fs.writeFileSync(this.configPath, yamlStr, 'utf-8');
    } catch (err) {
      console.error('[ConfigManager] 持久化配置失败:', err);
    }
  }
}

export const configManager = new ConfigManager();
