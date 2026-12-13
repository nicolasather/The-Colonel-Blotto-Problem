import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { RoomManager, HttpError } from './room-manager';

/** Guards against oversized request bodies (1 MB is far above any legit payload). */
const MAX_BODY_BYTES = 1_000_000;

/**
 * Per-IP sliding-window rate limit on /api/ calls (defense in depth against
 * room-code enumeration and join squatting). Generous enough for normal
 * polling play (one state poll per ~800 ms per tab, plus bursts at round
 * boundaries), tight enough to slow brute-force scans to a crawl.
 */
const RATE_LIMIT_REQUESTS = 120;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_TRACKED_IPS = 10_000;

interface RateBucket {
  timestamps: number[];
}

const rateBuckets = new Map<string, RateBucket>();

function pruneRateBuckets(now: number): void {
  for (const [ip, bucket] of rateBuckets) {
    bucket.timestamps = bucket.timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (bucket.timestamps.length === 0) {
      rateBuckets.delete(ip);
    }
  }
}

function rateLimitExceeded(ip: string): boolean {
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket) {
    if (rateBuckets.size >= RATE_LIMIT_MAX_TRACKED_IPS) {
      pruneRateBuckets(now);
      if (rateBuckets.size >= RATE_LIMIT_MAX_TRACKED_IPS) {
        return false; // Fail open rather than dropping all new clients.
      }
    }
    bucket = { timestamps: [] };
    rateBuckets.set(ip, bucket);
  }
  bucket.timestamps = bucket.timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (bucket.timestamps.length >= RATE_LIMIT_REQUESTS) {
    return true;
  }
  bucket.timestamps.push(now);
  return false;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message });
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpError(413, 'request body too large');
    }
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'JSON body must be an object');
  }
  return parsed as Record<string, unknown>;
}

function stringField(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return typeof value === 'string' ? value : '';
}

function numberField(body: Record<string, unknown>, key: string): number {
  const value = body[key];
  return typeof value === 'number' ? value : Number.NaN;
}

/**
 * Serves a file from publicDir, guarding against path traversal.
 * Returns true when a response was sent, false for a 404.
 */
async function serveStatic(
  res: ServerResponse,
  publicDir: string,
  requestPath: string,
): Promise<boolean> {
  const relative = requestPath === '/' ? 'index.html' : requestPath.replace(/^\//, '');
  // Decode %2F/%5C-style encoded separators before resolving, so a request
  // for "..%2Fsecret" stays confined to publicDir and is rejected as a 400
  // instead of being served.
  let decoded: string;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    sendError(res, 400, 'invalid path');
    return true;
  }
  const safeRelative = normalize(decoded.replace(/[\\/]/g, '/')).replace(/^(\.\.\/)+/, '');
  const filePath = normalize(join(publicDir, safeRelative));
  if (!(filePath === publicDir || filePath.startsWith(publicDir + '/') || filePath.startsWith(publicDir + '\\'))) {
    sendError(res, 400, 'invalid path');
    return true;
  }
  const contentType = MIME_TYPES[extname(filePath).toLowerCase()];
  if (!contentType) {
    return false;
  }
  try {
    const data = await readFile(filePath);
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  url: URL,
  rooms: RoomManager,
): Promise<boolean> {
  const method = req.method ?? 'GET';

  if (pathname === '/api/health' && method === 'GET') {
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (pathname === '/api/rooms' && method === 'POST') {
    const body = await readJsonBody(req);
    const result = rooms.createRoom(stringField(body, 'hostName'), {
      playerCount: numberField(body, 'playerCount'),
      castleValues: Array.isArray(body.castleValues)
        ? [...(body.castleValues as number[])]
        : (body.castleValues as never),
      soldiersPerPlayer: numberField(body, 'soldiersPerPlayer'),
    });
    sendJson(res, 201, result);
    return true;
  }

  const match = pathname.match(/^\/api\/rooms\/([^/]+)(?:\/(join|start|submit|state))?$/);
  if (!match) {
    return false;
  }
  const code = decodeURIComponent(match[1]);
  const action = match[2] ?? '';

  if (action === 'join' && method === 'POST') {
    const body = await readJsonBody(req);
    sendJson(res, 200, rooms.joinRoom(code, stringField(body, 'playerName')));
    return true;
  }

  if (action === 'start' && method === 'POST') {
    const body = await readJsonBody(req);
    const result = rooms.startRoom(
      code,
      stringField(body, 'playerId'),
      stringField(body, 'token'),
    );
    sendJson(res, 200, result);
    return true;
  }

  if (action === 'submit' && method === 'POST') {
    const body = await readJsonBody(req);
    const result = rooms.submit(
      code,
      stringField(body, 'playerId'),
      stringField(body, 'token'),
      numberField(body, 'troops'),
    );
    sendJson(res, 200, result);
    return true;
  }

  if ((action === 'state' || action === '') && method === 'GET') {
    const playerId = url.searchParams.get('playerId');
    const token = url.searchParams.get('token');
    const state = rooms.getPlayerView(code, playerId, token);
    sendJson(res, 200, { state });
    return true;
  }

  return false;
}

/**
 * Builds (but does not start) the HTTP server.
 * Static assets are served from `<repo>/public`, resolved relative to
 * this file (dist/server/server.js) at runtime.
 */
export function createServer(): Server {
  const rooms = new RoomManager();
  const publicDir = join(__dirname, '..', '..', 'public');

  const server = createHttpServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const pathname = url.pathname;

        if (pathname.startsWith('/api/')) {
          const clientIp = req.socket.remoteAddress ?? 'unknown';
          if (rateLimitExceeded(clientIp)) {
            sendError(res, 429, 'too many requests');
            return;
          }
          const handled = await handleApi(req, res, pathname, url, rooms);
          if (!handled) {
            sendError(res, 404, 'not found');
          }
          return;
        }

        if ((req.method ?? 'GET') !== 'GET') {
          sendError(res, 405, 'method not allowed');
          return;
        }

        const served = await serveStatic(res, publicDir, pathname);
        if (!served) {
          sendError(res, 404, 'not found');
        }
      } catch (err) {
        if (err instanceof HttpError) {
          sendError(res, err.status, err.message);
        } else {
          sendError(res, 500, 'internal server error');
        }
      }
    })();
  });

  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const server = createServer();
  server.listen(port, () => {
    // eslint-disable-next-line no-console
    console.log(`Colonel Blotto server listening at http://localhost:${port}`);
  });
}
