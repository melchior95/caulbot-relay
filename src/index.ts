/**
 * CaulBot Webhook Relay
 *
 * A tiny HTTP-to-WebSocket bridge. Twilio sends webhooks here,
 * we forward them to the user's local CaulBot over WebSocket.
 * No credentials, no audio, no storage — just a dumb pipe.
 */

import express from 'express';
import { createServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { randomUUID } from 'crypto';

// --- Token generation ---

export function generateToken(): string {
  return randomUUID();
}

// --- Rate limiter ---

export class RateLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private maxHits: number,
    private windowMs: number,
  ) {}

  check(key: string): boolean {
    const now = Date.now();
    const timestamps = this.hits.get(key) ?? [];
    const valid = timestamps.filter(t => now - t < this.windowMs);
    if (valid.length >= this.maxHits) {
      return false;
    }
    valid.push(now);
    this.hits.set(key, valid);
    return true;
  }
}

// --- State ---

const connections = new Map<string, WebSocket>();
const pendingRequests = new Map<string, {
  resolve: (value: { status: number; headers: Record<string, string>; body: string }) => void;
  timer: ReturnType<typeof setTimeout>;
}>();

const registerLimiter = new RateLimiter(10, 3600000); // 10/hour per IP
const requestLimiter = new RateLimiter(60, 60000);    // 60/min per token
const MAX_CONNECTIONS = 100;

// --- Express app ---

const app = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.raw({ type: '*/*', limit: '1mb' }));

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', connections: connections.size });
});

// Registration
app.post('/register', (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';

  if (!registerLimiter.check(ip)) {
    res.status(429).json({ error: 'Too many registrations. Try again later.' });
    return;
  }

  if (connections.size >= MAX_CONNECTIONS) {
    res.status(503).json({ error: 'Relay is at capacity. Try again later.' });
    return;
  }

  const token = generateToken();
  const host = req.get('host') || 'localhost';
  const protocol = req.get('x-forwarded-proto') || req.protocol;
  const webhookBaseUrl = `${protocol}://${host}/r/${token}`;

  res.json({ token, webhookBaseUrl });
});

// Webhook forwarding
app.all('/r/:token/*path', (req, res) => {
  const { token } = req.params;

  if (!requestLimiter.check(token)) {
    res.status(429).send('Rate limit exceeded');
    return;
  }

  const ws = connections.get(token);
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    res.status(502).send('CaulBot is not connected');
    return;
  }

  const requestId = randomUUID();
  const originalPath = req.originalUrl.replace(`/r/${token}`, '');

  const message = JSON.stringify({
    id: requestId,
    method: req.method,
    path: originalPath,
    headers: req.headers,
    body: typeof req.body === 'string' ? req.body :
          Buffer.isBuffer(req.body) ? req.body.toString() :
          JSON.stringify(req.body),
  });

  const responsePromise = new Promise<{ status: number; headers: Record<string, string>; body: string }>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId);
      reject(new Error('Timeout'));
    }, 30000);
    pendingRequests.set(requestId, { resolve, timer });
  });

  ws.send(message);

  responsePromise.then(response => {
    res.status(response.status);
    if (response.headers) {
      for (const [key, value] of Object.entries(response.headers)) {
        res.setHeader(key, value);
      }
    }
    res.send(response.body);
  }).catch(() => {
    res.status(504).send('CaulBot did not respond in time');
  });
});

// --- HTTP + WebSocket server ---

const server = createServer(app);
const wss = new WebSocketServer({ server });

wss.on('connection', (ws, req) => {
  const match = req.url?.match(/^\/ws\/([a-f0-9-]{36})$/);
  if (!match) {
    ws.close(4000, 'Invalid token format');
    return;
  }

  const token = match[1];

  const existing = connections.get(token);
  if (existing) {
    existing.close(4001, 'Replaced by new connection');
  }

  connections.set(token, ws);
  console.log(`Connected: ${token} (${connections.size} total)`);

  ws.on('message', (data) => {
    try {
      const response = JSON.parse(data.toString());
      const pending = pendingRequests.get(response.id);
      if (pending) {
        clearTimeout(pending.timer);
        pendingRequests.delete(response.id);
        pending.resolve({
          status: response.status,
          headers: response.headers || {},
          body: response.body || '',
        });
      }
    } catch {
      // Ignore malformed messages
    }
  });

  ws.on('close', () => {
    if (connections.get(token) === ws) {
      connections.delete(token);
      console.log(`Disconnected: ${token} (${connections.size} total)`);
    }
  });

  ws.on('error', () => {
    if (connections.get(token) === ws) {
      connections.delete(token);
    }
  });
});

const PORT = parseInt(process.env.PORT || '8080', 10);

// Only start listening when run directly (not when imported by tests)
const isMainModule = process.argv[1] && (
  process.argv[1].endsWith('/index.ts') ||
  process.argv[1].endsWith('/index.js') ||
  process.argv[1].endsWith('\\index.ts') ||
  process.argv[1].endsWith('\\index.js')
);

if (isMainModule) {
  server.listen(PORT, () => {
    console.log(`CaulBot Relay listening on port ${PORT}`);
    console.log(`Max connections: ${MAX_CONNECTIONS}`);
  });
}

export { app, server, wss };
