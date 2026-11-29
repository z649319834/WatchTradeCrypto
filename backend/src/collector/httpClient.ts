/**
 * 统一网络请求与 WebSocket 客户端工厂
 * 原生支持可选 HTTP/HTTPS 代理 (config.yaml -> collector.proxy_url 或环境变量 HTTPS_PROXY)
 */
import { fetch as undiciFetch, ProxyAgent, type Dispatcher, type RequestInit } from 'undici';
import { HttpsProxyAgent } from 'https-proxy-agent';
import WebSocket from 'ws';
import { configManager } from '../config/configManager.js';

let cachedProxyUrl = '';
let cachedDispatcher: Dispatcher | undefined;
let cachedWsAgent: HttpsProxyAgent<string> | undefined;

function ensureProxyAgents(): {
  dispatcher?: Dispatcher;
  wsAgent?: HttpsProxyAgent<string>;
} {
  const proxyUrl = configManager.getProxyUrl();
  if (proxyUrl !== cachedProxyUrl) {
    cachedProxyUrl = proxyUrl;
    if (proxyUrl) {
      try {
        cachedDispatcher = new ProxyAgent(proxyUrl);
        cachedWsAgent = new HttpsProxyAgent(proxyUrl);
      } catch (err) {
        console.warn('[HttpClient] 代理地址格式无效，回退为直连:', err);
        cachedDispatcher = undefined;
        cachedWsAgent = undefined;
      }
    } else {
      cachedDispatcher = undefined;
      cachedWsAgent = undefined;
    }
  }
  return { dispatcher: cachedDispatcher, wsAgent: cachedWsAgent };
}

export async function fetchJson<T = unknown>(
  url: string,
  init?: Omit<RequestInit, 'dispatcher'>,
  timeoutMs = 7000
): Promise<{ ok: boolean; status: number; data: T | null; latencyMs: number }> {
  const t0 = Date.now();
  const { dispatcher } = ensureProxyAgents();
  try {
    const res = await undiciFetch(url, {
      ...init,
      dispatcher,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'WatchTradeCrypto/2.0',
        ...(init?.headers || {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - t0;
    if (!res.ok) {
      return { ok: false, status: res.status, data: null, latencyMs };
    }
    const json = (await res.json()) as T;
    return { ok: true, status: res.status, data: json, latencyMs };
  } catch {
    return { ok: false, status: 0, data: null, latencyMs: Date.now() - t0 };
  }
}

export function createOutboundWebSocket(url: string): WebSocket {
  const { wsAgent } = ensureProxyAgents();
  return new WebSocket(url, {
    agent: wsAgent,
    handshakeTimeout: 8000,
    perMessageDeflate: false,
  });
}
