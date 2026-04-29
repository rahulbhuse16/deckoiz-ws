/**
 * websocket.js
 *
 * Persistent WebSocket server for TV ↔ Mobile communication.
 * Both session data and socket registry metadata are persisted in MongoDB
 * via session.store.js.
 *
 * ─── Connection URLs ──────────────────────────────────────────────────────────
 *   TV:     ws://host/ws?role=tv&sessionId=<id>
 *   Mobile: ws://host/ws?role=mobile&sessionId=<id>
 *
 * ─── Socket identity split ────────────────────────────────────────────────────
 *
 *   wsMap    (in-process, this file only)
 *   └─ socketId → live ws object
 *      The ws object cannot be serialised — it stays in memory.
 *
 *   sockets collection  (MongoDB, via store.registerSocket / unregisterSocket)
 *   └─ socketId, sessionId, role, connectedAt, lastSeenAt
 *      Queryable metadata; wiped on every startup; rebuilt as sockets connect.
 *
 *   getSessionSockets() fuses both layers:
 *     1. ask the store for metadata records matching (sessionId, role?)
 *     2. resolve each socketId → live ws via wsMap
 *     3. filter to OPEN sockets only
 *
 * ─── Never-fail guarantee ─────────────────────────────────────────────────────
 *   Any client with a sessionId is always admitted (getOrCreateSession).
 *   Sessions survive server restarts. Only explicit logout removes them.
 *
 * ─── Message contract (Mobile → Server → TV) ─────────────────────────────────
 *
 *   Mobile SENDS:
 *     { type: 'message', data: { type: 'artWork'|'collectionQueue'|..., payload: {...} } }
 *
 *   TV RECEIVES:
 *     { type: 'message', data: { type: 'artWork', payload: {...} } }
 *
 * ─── Server → Client events ──────────────────────────────────────────────────
 *   connected   → { type: 'connected',  connection_type, connection_count, sessionId }
 *   disconnect  → { type: 'disconnect', connection_type, sessionId, message }
 *   message     → { type: 'message',    data: { type, payload } }
 *   pong        → { type: 'pong',       ts }
 *   error       → { type: 'error',      code, message }
 */

'use strict';

const { WebSocketServer, WebSocket } = require('ws');
const url   = require('url');
const store = require('./session.store');

// ─── Config ───────────────────────────────────────────────────────────────────

const HEARTBEAT_INTERVAL = 25_000; // ms — native ping/pong cycle

// ─── Message type constants ───────────────────────────────────────────────────

const MSG = {
  CONNECTED:          'connected',
  DISCONNECT:         'disconnect',
  MESSAGE:            'message',
  RITUALS_COLLECTION: 'rituals_collection',
  PONG:               'pong',
  PING:               'ping',
  ERROR:              'error',
};

// ─────────────────────────────────────────────────────────────────────────────
// wsMap — live socket object registry (in-process only)
//
// Maps socketId → live ws object.
// All metadata (sessionId, role, timestamps) lives in the DB via the store.
// This Map is the ONLY place live ws objects are kept.
// ─────────────────────────────────────────────────────────────────────────────

let _socketCounter = 0;
const wsMap        = new Map(); // socketId → ws

function _nextSocketId(role) {
  return `${role}-${++_socketCounter}`;
}

function _storeWs(socketId, ws) {
  wsMap.set(socketId, ws);
}

function _removeWs(socketId) {
  wsMap.delete(socketId);
}

function _getWs(socketId) {
  return wsMap.get(socketId) || null;
}

// ─── Send helpers ─────────────────────────────────────────────────────────────

function send(ws, type, extra = {}) {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type, ...extra }));
}

function sendError(ws, message, code = 'ERROR') {
  send(ws, MSG.ERROR, { code, message });
  ws.close(4000, message);
}

// ─────────────────────────────────────────────────────────────────────────────
// Socket lookup helpers
// These query the DB for metadata then resolve live ws objects from wsMap.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Return all live, OPEN ws objects for a session, optionally filtered by role.
 * @param {string}      sessionId
 * @param {string|null} role       — 'tv' | 'mobile' | null (all roles)
 * @returns {Promise<Array<{ socketId, ws, role }>>}
 */
async function getSessionSockets(sessionId, role = null) {
  const records = await store.getSocketsBySession(sessionId, role);
  const result  = [];

  for (const rec of records) {
    const ws = _getWs(rec.socketId);
    if (ws && ws.readyState === WebSocket.OPEN) {
      result.push({ socketId: rec.socketId, ws, role: rec.role });
    }
  }

  return result;
}

/**
 * Return the first live OPEN peer ws for a session.
 * @param {string} sessionId
 * @param {string} ownRole    — the role of the caller ('tv' | 'mobile')
 * @returns {Promise<WebSocket|null>}
 */
async function getPeerSocket(sessionId, ownRole) {
  const peerRole = ownRole === 'tv' ? 'mobile' : 'tv';
  const peers    = await getSessionSockets(sessionId, peerRole);
  return peers.length ? peers[0].ws : null;
}

/**
 * Count all live OPEN connections for a session (both roles).
 * @param {string} sessionId
 * @returns {Promise<number>}
 */
async function getConnectionCount(sessionId) {
  const all = await getSessionSockets(sessionId, null);
  return all.length;
}

// ─── Auth ─────────────────────────────────────────────────────────────────────

async function authenticate(query, ws) {
  const { role, sessionId } = query;

  if (!role || !sessionId) {
    sendError(ws, 'role and sessionId are required', 'MISSING_PARAMS');
    return null;
  }

  if (role !== 'tv' && role !== 'mobile') {
    sendError(ws, 'role must be "tv" or "mobile"', 'INVALID_ROLE');
    return null;
  }

  // getOrCreateSession: never returns null — see store for guarantee details
  const session = await store.getOrCreateSession(sessionId);
  return { session, role };
}

// ─── Heartbeat ────────────────────────────────────────────────────────────────

function startHeartbeat(wss) {
  const interval = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (!ws._isAlive) {
        console.log(`[WS] Terminating unresponsive socket: ${ws._socketId}`);
        ws.terminate();
        return;
      }
      ws._isAlive = false;
      ws.ping(); // native WS ping → pong event refreshes _isAlive
    });
  }, HEARTBEAT_INTERVAL);

  wss.on('close', () => clearInterval(interval));
}

// ─── Connection handler ───────────────────────────────────────────────────────

async function onConnection(ws, req) {
  const query = url.parse(req.url, true).query;

  // ── 1. Auth ───────────────────────────────────────────────────────────────
  const auth = await authenticate(query, ws);
  if (!auth) return;

  const { session, role } = auth;

  // ── 2. Auto-pair on first mobile connect ──────────────────────────────────
  if (role === 'mobile' && session.status === 'pending') {
    await store.pairSession(session.id);
    console.log(`[WS] Session ${session.id} auto-paired on mobile connect`);
  }

  // ── 3. Register socket ────────────────────────────────────────────────────
  //
  // Two-layer registration:
  //   a) wsMap       — socketId → live ws object (this process only)
  //   b) store/DB    — socketId metadata (durable, queryable)
  //
  const socketId = _nextSocketId(role);
  ws._socketId   = socketId;
  ws._sessionId  = session.id;
  ws._role       = role;
  ws._isAlive    = true;

  _storeWs(socketId, ws);
  await store.registerSocket(socketId, session.id, role);
  await store.updateSessionSocket(session.id, role, socketId);

  const connectionCount = await getConnectionCount(session.id);

  // ── 4. Confirm to THIS client ─────────────────────────────────────────────
  send(ws, MSG.CONNECTED, {
    connection_type:  role,
    connection_count: connectionCount,
    sessionId:        session.id,
  });

  // ── 5. Notify peer that this device joined ────────────────────────────────
  const peer = await getPeerSocket(session.id, role);
  if (peer) {
    send(peer, MSG.CONNECTED, {
      connection_type:  role,
      connection_count: connectionCount,
      sessionId:        session.id,
    });
  }

  console.log(
    `[WS] ${role} connected | session=${session.id} | socket=${socketId} | peers=${connectionCount}`
  );

  // ── 6. Native pong ────────────────────────────────────────────────────────
  ws.on('pong', () => {
    ws._isAlive = true;
    store.touchSocket(socketId); // update lastSeenAt in DB (fire-and-forget)
  });

  // ── 7. Message handler ────────────────────────────────────────────────────
  ws.on('message', (raw) => {
    // Message handler is intentionally synchronous for low latency.
    // getPeerSocket is async, so we wrap the relay in an immediately-invoked
    // async function and catch any errors to prevent unhandled rejections.
    (async () => {
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        send(ws, MSG.ERROR, { code: 'INVALID_JSON', message: 'Message must be valid JSON' });
        return;
      }

      // ── Application ping ────────────────────────────────────────────────
      if (data.type === MSG.PING) {
        ws._isAlive = true;
        store.touchSocket(socketId);
        send(ws, MSG.PONG, { ts: Date.now() });
        return;
      }

      // ── Main relay ───────────────────────────────────────────────────────
      //
      // Mobile sends:  { type: 'message', data: { type: 'artWork', payload: {...} } }
      // Server relays: { type: 'message', data: { type: 'artWork', payload: {...} } }
      //
      if (data.type === MSG.MESSAGE) {
        const peerWs = await getPeerSocket(session.id, role);
        if (peerWs) {
          send(peerWs, MSG.MESSAGE, { data: data.data ?? null });
        } else {
          console.log(`[WS] Peer offline for session ${session.id} — message dropped`);
        }
        return;
      }

      // ── rituals_collection shortcut ──────────────────────────────────────
      if (data.type === MSG.RITUALS_COLLECTION && Array.isArray(data.payload)) {
        const peerWs = await getPeerSocket(session.id, role);
        if (peerWs) {
          send(peerWs, MSG.RITUALS_COLLECTION, { payload: data.payload });
        }
        return;
      }

      // ── TV reconnect signal ──────────────────────────────────────────────
      if (data.type === 'reconnected') {
        const peerWs = await getPeerSocket(session.id, role);
        if (peerWs) {
          send(peerWs, 'reconnected', { role, sessionId: session.id });
        }
        return;
      }

      console.warn(
        `[WS] Unhandled type "${data.type}" from ${role} | session=${session.id}`
      );
    })().catch((err) =>
      console.error(`[WS] Error in message handler | session=${session.id} |`, err.message)
    );
  });

  // ── 8. Disconnect handler ─────────────────────────────────────────────────
  ws.on('close', async (code) => {
    console.log(
      `[WS] ${role} disconnected | session=${session.id} | socket=${socketId} | code=${code}`
    );

    // Remove from both layers
    _removeWs(socketId);
    await store.unregisterSocket(socketId);
    await store.clearSessionSocket(session.id, role);

    // Notify peer
    const peerWs = await getPeerSocket(session.id, role);
    if (peerWs) {
      send(peerWs, MSG.DISCONNECT, {
        connection_type: role,
        sessionId:       session.id,
        message:         'Peer disconnected. It will reconnect automatically.',
      });
    }
  });

  ws.on('error', (err) => {
    console.error(
      `[WS] Error | session=${session.id} | socket=${socketId} | ${err.message}`
    );
  });
}

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Attach a WebSocket server to an existing HTTP/HTTPS server.
 *
 * Usage:
 *   const http            = require('http');
 *   const app             = require('./app');
 *   const attachWebSocket = require('./websocket');
 *
 *   const server = http.createServer(app);
 *   attachWebSocket(server);
 *   server.listen(3000);
 */
function attachWebSocket(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  startHeartbeat(wss);

  wss.on('connection', (ws, req) => {
    onConnection(ws, req).catch((err) => {
      console.error('[WS] Unhandled error in onConnection:', err.message);
      ws.terminate();
    });
  });

  wss.on('error', (err) => console.error('[WSS] Server error:', err.message));

  console.log('[WSS] WebSocket server attached at /ws');
  return wss;
}

module.exports = attachWebSocket;