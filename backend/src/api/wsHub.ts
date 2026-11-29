/**
 * 前端全局实时推送 WebSocket 网关 (/ws/stream)
 * 内置底层 Socket EPIPE / ECONNRESET 异常隔离，防止页面高频刷新或断连冲击进程
 */
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';

export class WebSocketHub {
  private wss: WebSocketServer;
  private clients = new Set<WebSocket>();

  constructor() {
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on('error', () => {
      // 忽略服务端级别瞬态套接字异常
    });

    this.wss.on('connection', (ws: WebSocket) => {
      this.clients.add(ws);

      const rawSocket = (ws as unknown as { _socket?: { on?: (ev: string, cb: () => void) => void } })._socket;
      rawSocket?.on?.('error', () => {});

      ws.on('message', (raw) => {
        const text = raw.toString().trim();
        if (text === 'ping' && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }), () => {});
        }
      });

      ws.on('close', () => {
        this.clients.delete(ws);
      });

      ws.on('error', () => {
        this.clients.delete(ws);
      });
    });
  }

  public attachToServer(server: HttpServer): void {
    server.on('upgrade', (request: IncomingMessage, socket, head) => {
      // 第一时间挂载底层 TCP Socket 错误捕获，严防客户端握手半途断开抛出未捕获 EPIPE
      socket.on('error', () => {});

      try {
        const urlObj = new URL(request.url || '/', 'http://127.0.0.1');
        if (urlObj.pathname === '/ws/stream') {
          this.wss.handleUpgrade(request, socket, head, (ws) => {
            this.wss.emit('connection', ws, request);
          });
        } else {
          socket.destroy();
        }
      } catch {
        socket.destroy();
      }
    });
  }

  public broadcast(eventType: string, data: unknown): void {
    if (this.clients.size === 0) return;
    const payload = JSON.stringify({
      type: eventType,
      data,
      ts: Date.now(),
    });

    for (const client of Array.from(this.clients)) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload, (err) => {
          if (err) {
            this.clients.delete(client);
          }
        });
      } else if (
        client.readyState === WebSocket.CLOSED ||
        client.readyState === WebSocket.CLOSING
      ) {
        this.clients.delete(client);
      }
    }
  }

  public closeAll(): void {
    for (const client of this.clients) {
      try {
        client.close();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    this.wss.close();
  }
}

export const wsHub = new WebSocketHub();
