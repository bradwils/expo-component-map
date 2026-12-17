/**
 * A small localhost HTTP proxy in front of the Expo (Metro) dev server.
 * Pure Node, no `vscode` import, so tests can run it directly.
 *
 *   browser / panel iframe  ->  http://127.0.0.1:<port>  ->  http://localhost:8081 (Metro)
 *
 * - Everything is forwarded, including WebSocket upgrades (Metro's /hot and
 *   /message sockets, so Fast Refresh keeps working).
 * - HTML gets the inspector <script>; lazy bundles get a sourceURL (inject.ts).
 * - Serves the inspector script at /__expo_map/inspector.js and a WebSocket at
 *   /__expo_map/ws that connects the page to the extension.
 *
 * Nothing runs until start(); stop() closes every socket.
 */
import { EventEmitter } from 'events';
import * as http from 'http';
import type { AddressInfo, Socket } from 'net';
import { WebSocket, WebSocketServer } from 'ws';
import { responseHeaders, rewriteBody, rewriteKind } from './inject';
import { INSPECTOR_PATH, WS_PATH, type FromPage, type ToPage } from './protocol';

export interface ProxyOptions {
  /** Dev server origin, e.g. http://localhost:8081. */
  target: string;
  /** Returns the inspector script source (read lazily, so rebuilds are picked up). */
  inspectorScript: () => string | Buffer;
  host?: string;
  port?: number;
}

export interface PageClient {
  id: number;
  socket: WebSocket;
  href?: string;
}

export class InspectorProxy extends EventEmitter {
  private server: http.Server | undefined;
  private wss: WebSocketServer | undefined;
  private readonly sockets = new Set<Socket>();
  private readonly clients = new Map<number, PageClient>();
  private nextId = 1;
  private _url: string | undefined;
  readonly target: URL;

  constructor(private readonly opts: ProxyOptions) {
    super();
    this.target = new URL(opts.target);
  }

  get url(): string | undefined {
    return this._url;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  get running(): boolean {
    return !!this.server;
  }

  on(event: 'message', l: (msg: FromPage, client: PageClient) => void): this;
  on(event: 'connect' | 'disconnect', l: (client: PageClient) => void): this;
  on(event: 'error', l: (err: Error) => void): this;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, l: (...args: any[]) => void): this {
    return super.on(event, l);
  }

  async start(): Promise<string> {
    if (this._url) return this._url;
    const server = http.createServer((req, res) => this.onRequest(req, res));
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket as Socket, head));
    server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    wss.on('connection', (ws) => this.onPageSocket(ws));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.opts.port ?? 0, this.opts.host ?? '127.0.0.1', () => resolve());
    });
    this.server = server;
    this.wss = wss;
    const { port } = server.address() as AddressInfo;
    this._url = `http://${this.opts.host ?? '127.0.0.1'}:${port}`;
    return this._url;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this._url = undefined;
    for (const c of this.clients.values()) c.socket.terminate();
    this.clients.clear();
    this.wss?.close();
    this.wss = undefined;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Send a message to every connected page. */
  send(msg: ToPage): void {
    const data = JSON.stringify(msg);
    for (const c of this.clients.values()) if (c.socket.readyState === WebSocket.OPEN) c.socket.send(data);
  }

  sendTo(client: PageClient, msg: ToPage): void {
    if (client.socket.readyState === WebSocket.OPEN) client.socket.send(JSON.stringify(msg));
  }

  // -------------------------------------------------------------------------

  private onPageSocket(ws: WebSocket): void {
    const client: PageClient = { id: this.nextId++, socket: ws };
    this.clients.set(client.id, client);
    ws.on('message', (data) => {
      let msg: FromPage;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (msg.type === 'hello' || msg.type === 'route') client.href = msg.href;
      this.emit('message', msg, client);
    });
    ws.on('close', () => {
      this.clients.delete(client.id);
      this.emit('disconnect', client);
    });
    ws.on('error', () => undefined);
    this.emit('connect', client);
  }

  private upstreamHeaders(req: http.IncomingMessage): http.OutgoingHttpHeaders {
    const headers: http.OutgoingHttpHeaders = { ...req.headers, host: this.target.host };
    const own = req.headers.host ? `http://${req.headers.host}` : undefined;
    if (own && req.headers.origin === own) headers.origin = this.target.origin;
    if (own && typeof req.headers.referer === 'string' && req.headers.referer.startsWith(own)) {
      headers.referer = this.target.origin + req.headers.referer.slice(own.length);
    }
    return headers;
  }

  private onRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = req.url ?? '/';
    if (url.split('?')[0] === INSPECTOR_PATH) {
      let body: string | Buffer;
      try {
        body = this.opts.inspectorScript();
      } catch (e) {
        res.writeHead(500, { 'content-type': 'text/plain' }).end(String(e));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' }).end(body);
      return;
    }

    const upstream = http.request(
      {
        protocol: this.target.protocol,
        hostname: this.target.hostname,
        port: this.target.port,
        method: req.method,
        path: url,
        headers: this.upstreamHeaders(req),
      },
      (up) => {
        const headers = responseHeaders(up.headers);
        const kind = up.statusCode === 200 ? rewriteKind(req.method, url, up.headers['content-type']) : undefined;
        if (!kind) {
          res.writeHead(up.statusCode ?? 502, up.statusMessage, headers);
          up.pipe(res);
          return;
        }
        const chunks: Buffer[] = [];
        up.on('data', (c: Buffer) => chunks.push(c));
        up.on('end', () => {
          try {
            const publicUrl = `http://${req.headers.host ?? this.target.host}${url}`;
            const out = rewriteBody(kind, Buffer.concat(chunks), headers, publicUrl);
            res.writeHead(200, up.statusMessage, out.headers).end(out.body);
          } catch (e) {
            // Could not decode: pass the original through.
            res.writeHead(200, up.statusMessage, headers).end(Buffer.concat(chunks));
            this.emit('error', e as Error);
          }
        });
        up.on('error', () => res.destroy());
      },
    );
    upstream.on('error', (e) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(502, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(unreachablePage(this.target.origin, e));
    });
    req.pipe(upstream);
  }

  private onUpgrade(req: http.IncomingMessage, socket: Socket, head: Buffer): void {
    const url = req.url ?? '/';
    if (url.split('?')[0] === WS_PATH) {
      this.wss?.handleUpgrade(req, socket, head, (ws) => this.wss?.emit('connection', ws, req));
      return;
    }
    // Pass anything else (Metro HMR, Expo message socket) straight through.
    const upstream = http.request({
      protocol: this.target.protocol,
      hostname: this.target.hostname,
      port: this.target.port,
      method: req.method,
      path: url,
      headers: this.upstreamHeaders(req),
    });
    upstream.on('upgrade', (res, upSocket, upHead) => {
      const lines = [`HTTP/1.1 ${res.statusCode} ${res.statusMessage}`];
      for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
      socket.write(lines.join('\r\n') + '\r\n\r\n');
      if (upHead.length) socket.write(upHead);
      if (head.length) upSocket.write(head);
      this.sockets.add(upSocket);
      upSocket.on('close', () => this.sockets.delete(upSocket));
      upSocket.pipe(socket).pipe(upSocket);
      upSocket.on('error', () => socket.destroy());
      socket.on('error', () => upSocket.destroy());
    });
    upstream.on('response', (res) => {
      // Upstream refused the upgrade: relay its answer.
      const lines = [`HTTP/1.1 ${res.statusCode} ${res.statusMessage}`];
      for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
      socket.write(lines.join('\r\n') + '\r\n\r\n');
      res.pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    upstream.end();
  }
}

function unreachablePage(target: string, e: Error): string {
  const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="3"><title>Waiting for Expo</title>
<style>body{font:14px system-ui,sans-serif;color:#555;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center;padding:16px}</style></head>
<body><div><p><b>Expo dev server not reachable</b></p><p>${esc(target)}<br><small>${esc(e.message)}</small></p>
<p>Run <code>npx expo start --web</code>. This page retries every 3 seconds.</p></div></body></html>`;
}

/** Ask Metro whether it is up (`GET /status` answers `packager-status:running`). */
export function checkDevServer(target: string, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    let u: URL;
    try {
      u = new URL('/status', target);
    } catch {
      resolve(false);
      return;
    }
    const req = http.get(u, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve(res.statusCode === 200 && body.includes('running')));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}
