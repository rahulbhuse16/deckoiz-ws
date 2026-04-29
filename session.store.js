/**
 * session.store.js
 *
 * MongoDB-backed store for both Sessions and the Socket registry.
 *
 * ─── Collections ──────────────────────────────────────────────────────────────
 *
 *  sessions   — long-lived, survive restarts, never expire unless logout
 *  sockets    — short-lived metadata mirror of the runtime socket registry
 *               (the live ws object lives in websocket.js's wsMap; this
 *                collection holds the queryable metadata beside it)
 *
 * ─── Session shape ────────────────────────────────────────────────────────────
 * {
 *   id:             string   — session identifier (embedded in QR code)
 *   status:         'pending' | 'paired' | 'connected' | 'disconnected'
 *   tvSocketId:     string | null
 *   mobileSocketId: string | null
 *   createdAt:      number   (ms)
 *   pairedAt:       number | null
 *   lastSeenAt:     number   (ms)
 *   meta:           object
 * }
 *
 * ─── Socket record shape ─────────────────────────────────────────────────────
 * {
 *   socketId:    string   — e.g. 'tv-1', 'mobile-2'
 *   sessionId:   string   — owning session
 *   role:        'tv' | 'mobile'
 *   connectedAt: number   (ms)
 *   lastSeenAt:  number   (ms)
 * }
 *
 * ─── Why keep sockets in DB? ─────────────────────────────────────────────────
 *  • Full auditability — every connection/disconnection is recorded
 *  • Works naturally with multi-instance deployments (each instance
 *    only resolves its own live ws refs, but all metadata is visible)
 *  • Admin endpoints can query "how many TV sockets are open right now"
 *    without walking the in-process wsMap
 *  • Stale records are wiped on every startup so they never accumulate
 *
 * ─── Design principles ────────────────────────────────────────────────────────
 *  • Sessions NEVER expire — only explicit logout removes them
 *  • Socket records are always wiped on restart (ws objects don't survive)
 *  • In-memory cache (Map) in front of MongoDB for hot-path reads
 *  • All public functions are async — callers must await them
 */

'use strict';

const crypto   = require('crypto');
const mongoose = require('mongoose');

// ─── Config ───────────────────────────────────────────────────────────────────

const SESSION_TTL_DAYS = 365; // GC only truly abandoned sessions

const MONGODB_URI ='mongodb+srv://rahulbhuse2001:LxegVE7Qqy0AT7zD@moneymap.jccskg6.mongodb.net/HrDB?retryWrites=true&w=majority&appName=MoneyMap';

// ─────────────────────────────────────────────────────────────────────────────
// SCHEMA: sessions
// ─────────────────────────────────────────────────────────────────────────────

const sessionSchema = new mongoose.Schema(
  {
    id: {
      type:     String,
      required: true,
      unique:   true,
      index:    true,
    },
    status: {
      type:    String,
      enum:    ['pending', 'paired', 'connected', 'disconnected'],
      default: 'pending',
    },
    // Mirrors the socketId currently registered for each role.
    // Reset to null on every server start — runtime-only reference.
    tvSocketId:     { type: String, default: null },
    mobileSocketId: { type: String, default: null },

    createdAt:  { type: Number, default: () => Date.now() },
    pairedAt:   { type: Number, default: null },
    lastSeenAt: { type: Number, default: () => Date.now() },

    meta: { type: mongoose.Schema.Types.Mixed, default: {} },

    // TTL anchor — updated on every write so active sessions never expire
    expireAt: { type: Date, default: null },
  },
  { versionKey: false, strict: true }
);

// MongoDB TTL index: auto-delete when expireAt is in the past
sessionSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

const SessionModel =
  mongoose.models.Session || mongoose.model('Session', sessionSchema);

// ─────────────────────────────────────────────────────────────────────────────
// SCHEMA: sockets
// ─────────────────────────────────────────────────────────────────────────────

const socketSchema = new mongoose.Schema(
  {
    socketId: {
      type:     String,
      required: true,
      unique:   true,
      index:    true,
    },
    sessionId: {
      type:     String,
      required: true,
      index:    true,  // fast lookup of all sockets for a session
    },
    role: {
      type:     String,
      enum:     ['tv', 'mobile'],
      required: true,
    },
    connectedAt: { type: Number, default: () => Date.now() },
    lastSeenAt:  { type: Number, default: () => Date.now() },
  },
  { versionKey: false, strict: true }
);

// Compound index — the most common query pattern
socketSchema.index({ sessionId: 1, role: 1 });

const SocketModel =
  mongoose.models.Socket || mongoose.model('Socket', socketSchema);

// ─────────────────────────────────────────────────────────────────────────────
// In-memory caches
// ─────────────────────────────────────────────────────────────────────────────

const sessionCache = new Map(); // sessionId  → plain session object
const socketCache  = new Map(); // socketId   → plain socket record

function _sessionCacheSet(s) { sessionCache.set(s.id, s);           }
function _socketCacheSet(r)  { socketCache.set(r.socketId, r);      }

// ─────────────────────────────────────────────────────────────────────────────
// MongoDB connection
// ─────────────────────────────────────────────────────────────────────────────

let _connected = false;

async function _connect() {
  if (_connected) return;
  try {
    await mongoose.connect(MONGODB_URI, {
      serverSelectionTimeoutMS: 10_000,
      socketTimeoutMS:          0,       // no socket timeout — keep-alive forever
      connectTimeoutMS:         10_000,
      maxPoolSize:              10,
      heartbeatFrequencyMS:     10_000,  // keep the connection alive across idle periods
    });
    _connected = true;
    console.log('[Store] MongoDB connected:', MONGODB_URI);

    // ── Startup cleanup ────────────────────────────────────────────────────
    // 1. Wipe ALL socket records — live ws objects never survive a restart
    const { deletedCount } = await SocketModel.deleteMany({});
    console.log(`[Store] Cleared ${deletedCount} stale socket records on startup`);

    // 2. Reset sessions that were left in 'connected' state
    await SessionModel.updateMany(
      {
        $or: [
          { status:         'connected'     },
          { tvSocketId:     { $ne: null }   },
          { mobileSocketId: { $ne: null }   },
        ],
      },
      {
        $set: {
          status:         'disconnected',
          tvSocketId:     null,
          mobileSocketId: null,
        },
      }
    );

    // 3. Pre-warm session cache
    const allSessions = await SessionModel.find({}).lean();
    for (const doc of allSessions) {
      delete doc._id;
      delete doc.expireAt;
      _sessionCacheSet(doc);
    }
    console.log(`[Store] Session cache warmed with ${allSessions.length} entries`);

  } catch (err) {
    console.error('[Store] MongoDB connection failed:', err.message);
    setTimeout(_connect, 5_000); // retry — never crash on DB hiccup
  }
}

mongoose.connection.on('disconnected', () => {
  _connected = false;
  console.warn('[Store] MongoDB disconnected — will retry');
  setTimeout(_connect, 5_000);
});

mongoose.connection.on('error', (err) => {
  console.error('[Store] MongoDB error:', err.message);
});

// ─────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ─────────────────────────────────────────────────────────────────────────────

async function _persistSession(session) {
  const expireAt = new Date(
    session.lastSeenAt + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000
  );
  try {
    await SessionModel.findOneAndUpdate(
      { id: session.id },
      { ...session, expireAt },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  } catch (err) {
    console.error(`[Store] Failed to persist session ${session.id}:`, err.message);
  }
}

function _touchSession(session) {
  session.lastSeenAt = Date.now();
  _sessionCacheSet(session);
  _persistSession(session); // async fire-and-forget
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC API — Sessions
// ─────────────────────────────────────────────────────────────────────────────

/** Generate a new unique session ID. */
function generateSessionId() {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * Create a new session.
 * Idempotent — if a session with this ID already exists, it is returned as-is.
 * Safe to call on every TV startup.
 */
async function createSession(id = null, meta = {}) {
  const sessionId = id || generateSessionId();

  if (sessionCache.has(sessionId)) {
    const existing = sessionCache.get(sessionId);
    _touchSession(existing);
    return existing;
  }

  const dbDoc = await SessionModel.findOne({ id: sessionId }).lean();
  if (dbDoc) {
    delete dbDoc._id;
    delete dbDoc.expireAt;
    _sessionCacheSet(dbDoc);
    _touchSession(dbDoc);
    return dbDoc;
  }

  const session = {
    id:             sessionId,
    status:         'pending',
    tvSocketId:     null,
    mobileSocketId: null,
    createdAt:      Date.now(),
    pairedAt:       null,
    lastSeenAt:     Date.now(),
    meta,
  };

  _sessionCacheSet(session);
  await _persistSession(session);
  console.log(`[Store] Created session ${sessionId}`);
  return session;
}

/**
 * Get or transparently recreate a session.
 * Never returns null — clients with a valid sessionId are always admitted.
 */
async function getOrCreateSession(id, meta = {}) {
  if (sessionCache.has(id)) {
    const session = sessionCache.get(id);
    _touchSession(session);
    return session;
  }

  const doc = await SessionModel.findOne({ id }).lean();
  if (doc) {
    delete doc._id;
    delete doc.expireAt;
    doc.tvSocketId     = null;
    doc.mobileSocketId = null;
    if (doc.status === 'connected') doc.status = 'disconnected';
    _sessionCacheSet(doc);
    _touchSession(doc);
    return doc;
  }

  console.log(`[Store] Session ${id} not found — recreating (server restart?)`);
  return createSession(id, meta);
}

/**
 * Standard getSession — returns null if the session does not exist.
 */
async function getSession(id) {
  if (sessionCache.has(id)) return sessionCache.get(id);

  const doc = await SessionModel.findOne({ id }).lean();
  if (!doc) return null;

  delete doc._id;
  delete doc.expireAt;
  _sessionCacheSet(doc);
  return doc;
}

/** Mark a session as paired. */
async function pairSession(id) {
  const session = sessionCache.get(id) || (await getSession(id));
  if (!session) return null;

  if (session.status === 'pending') {
    session.status   = 'paired';
    session.pairedAt = Date.now();
    _touchSession(session);
    console.log(`[Store] Session ${id} paired`);
  }
  return session;
}

/** Update which socketId is live for a given role. */
async function updateSessionSocket(id, role, socketId) {
  const session = sessionCache.get(id) || (await getSession(id));
  if (!session) return null;

  if (role === 'tv')     session.tvSocketId     = socketId;
  if (role === 'mobile') session.mobileSocketId = socketId;

  if (session.tvSocketId && session.mobileSocketId) {
    session.status = 'connected';
    if (!session.pairedAt) session.pairedAt = Date.now();
  }

  _touchSession(session);
  return session;
}

/** Clear a socket reference on disconnect. Session itself stays alive. */
async function clearSessionSocket(id, role) {
  const session = sessionCache.get(id) || (await getSession(id));
  if (!session) return;

  if (role === 'tv')     session.tvSocketId     = null;
  if (role === 'mobile') session.mobileSocketId = null;

  if (!session.tvSocketId && !session.mobileSocketId) {
    session.status = 'disconnected';
  }

  _touchSession(session);
}

/** Permanently delete a session and all its socket records (explicit logout only). */
async function deleteSession(id) {
  sessionCache.delete(id);

  // Evict any cached socket entries that belonged to this session
  for (const [socketId, rec] of socketCache.entries()) {
    if (rec.sessionId === id) socketCache.delete(socketId);
  }

  await Promise.all([
    SessionModel.deleteOne({ id }),
    SocketModel.deleteMany({ sessionId: id }),
  ]);

  console.log(`[Store] Session ${id} deleted (logout)`);
}

/** List all sessions — admin/debug. */
async function listSessions() {
  const docs = await SessionModel.find({}).lean();
  return docs.map((d) => { delete d._id; delete d.expireAt; return d; });
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC API — Socket registry
//
// NOTE: The live ws object is NEVER stored here.
//       websocket.js keeps a wsMap (socketId → ws) for that.
//       This layer stores only the metadata that can be serialised & queried.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Register a new socket connection in the DB.
 * Called by websocket.js immediately after a ws connection is accepted.
 *
 * @param {string} socketId  — unique socket identifier  (e.g. 'tv-3')
 * @param {string} sessionId — owning session ID
 * @param {string} role      — 'tv' | 'mobile'
 * @returns {object}         — the plain socket record
 */
async function registerSocket(socketId, sessionId, role) {
  const rec = {
    socketId,
    sessionId,
    role,
    connectedAt: Date.now(),
    lastSeenAt:  Date.now(),
  };

  _socketCacheSet(rec);

  try {
    await SocketModel.findOneAndUpdate(
      { socketId },
      rec,
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  } catch (err) {
    console.error(`[Store] Failed to register socket ${socketId}:`, err.message);
  }

  console.log(`[Store] Socket registered: ${socketId} (${role}) → session ${sessionId}`);
  return rec;
}

/**
 * Remove a socket record on disconnect.
 * @param {string} socketId
 */
async function unregisterSocket(socketId) {
  socketCache.delete(socketId);
  try {
    await SocketModel.deleteOne({ socketId });
  } catch (err) {
    console.error(`[Store] Failed to unregister socket ${socketId}:`, err.message);
  }
}

/**
 * Touch a socket's lastSeenAt (e.g. on application ping / heartbeat pong).
 * Fire-and-forget — safe to call on every heartbeat.
 * @param {string} socketId
 */
function touchSocket(socketId) {
  const rec = socketCache.get(socketId);
  if (!rec) return;
  rec.lastSeenAt = Date.now();
  // Async fire-and-forget
  SocketModel.updateOne({ socketId }, { $set: { lastSeenAt: rec.lastSeenAt } })
    .catch((err) => console.error(`[Store] touchSocket failed for ${socketId}:`, err.message));
}

/**
 * Return all socket records for a session, optionally filtered by role.
 * Returns only metadata — websocket.js overlays the live ws object via wsMap.
 *
 * @param {string}      sessionId
 * @param {string|null} role       — 'tv' | 'mobile' | null (both roles)
 * @returns {Promise<Array<{ socketId, sessionId, role, connectedAt, lastSeenAt }>>}
 */
async function getSocketsBySession(sessionId, role = null) {
  // Fast path: scan in-memory socket cache
  const fromCache = [];
  for (const rec of socketCache.values()) {
    if (rec.sessionId === sessionId && (role === null || rec.role === role)) {
      fromCache.push(rec);
    }
  }
  if (fromCache.length > 0) return fromCache;

  // Cold path: query DB (e.g. after a hot reload that cleared the JS cache)
  const query = { sessionId };
  if (role) query.role = role;

  const docs = await SocketModel.find(query).lean();
  return docs.map((d) => {
    delete d._id;
    _socketCacheSet(d);
    return d;
  });
}

/**
 * Wipe all socket records.
 * Called once on startup — stale records from a previous run can never map
 * to live ws objects so they must be purged before any connections open.
 */
async function clearAllSockets() {
  socketCache.clear();
  await SocketModel.deleteMany({});
  console.log('[Store] All socket records cleared (startup)');
}

/** List all open socket records — admin/debug. */
async function listSockets() {
  const docs = await SocketModel.find({}).lean();
  return docs.map((d) => { delete d._id; return d; });
}

// ─────────────────────────────────────────────────────────────────────────────
// Startup & graceful shutdown
// ─────────────────────────────────────────────────────────────────────────────

_connect();

async function _shutdown() {
  try {
    await mongoose.connection.close();
    console.log('[Store] MongoDB connection closed cleanly');
  } catch (_) { /* ignore */ }
}

process.on('SIGTERM', _shutdown);
process.on('SIGINT',  _shutdown);

// ─────────────────────────────────────────────────────────────────────────────
// Exports
// ─────────────────────────────────────────────────────────────────────────────

module.exports = {
  // ── Sessions ──────────────────────────────────────────────────────────────
  generateSessionId,
  createSession,
  getSession,
  getOrCreateSession,
  pairSession,
  updateSessionSocket,
  clearSessionSocket,
  deleteSession,
  listSessions,

  // ── Sockets ───────────────────────────────────────────────────────────────
  registerSocket,
  unregisterSocket,
  touchSocket,
  getSocketsBySession,
  clearAllSockets,
  listSockets,
};