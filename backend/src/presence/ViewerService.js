// backend/src/presence/ViewerService.js
// Manages active viewer sessions using in-memory Maps + heartbeat TTL.
// Viewer sessions expire automatically if heartbeat stops — no reliance on browser unload events.
//
// Data structure:
//   viewers: Map<busId, Map<sessionId, ViewerSession>>
//   ViewerSession: { studentId, lastSeen, expiresAt }

const crypto = require('crypto');
const ETAPollerManager = require('../eta/ETAPollerManager');

const VIEWER_TTL_MS       = parseInt(process.env.VIEWER_TTL_MS       || '60000', 10);
const CLEANUP_INTERVAL_MS = parseInt(process.env.VIEWER_CLEANUP_MS   || '30000', 10);
const MAX_SESSIONS_PER_STUDENT = 5; // prevent abuse

// Map<scopeKey, { busId, institutionId, sessions: Map<sessionId, ViewerSession> }>
const viewers = new Map();

let cleanupHandle = null;

function makeScopeKey(busId, institutionId = null) {
  return institutionId ? `${institutionId}::${busId}` : busId;
}

/**
 * Start the background cleanup interval to evict expired sessions.
 * Call this once on server startup.
 */
function startCleanupInterval() {
  if (cleanupHandle) return;
  cleanupHandle = setInterval(cleanupExpired, CLEANUP_INTERVAL_MS);
  console.log(`[ViewerService] Cleanup interval started (every ${CLEANUP_INTERVAL_MS}ms)`);
}

/**
 * Register a new viewer session for a bus (scoped per institution).
 * Returns the sessionId to be stored by the client.
 */
function registerViewer(busId, studentId, institutionId = null) {
  const key = makeScopeKey(busId, institutionId);
  if (!viewers.has(key)) {
    viewers.set(key, { busId, institutionId: institutionId || null, sessions: new Map() });
  }

  const entry = viewers.get(key);
  const busViewers = entry.sessions;

  // Enforce per-student session limit (anti-abuse)
  let studentSessions = 0;
  for (const session of busViewers.values()) {
    if (session.studentId === studentId) studentSessions++;
  }
  if (studentSessions >= MAX_SESSIONS_PER_STUDENT) {
    for (const [sid, session] of busViewers.entries()) {
      if (session.studentId === studentId) {
        busViewers.delete(sid);
        break;
      }
    }
  }

  const sessionId = crypto.randomUUID();
  const now = Date.now();
  busViewers.set(sessionId, {
    studentId,
    lastSeen: now,
    expiresAt: now + VIEWER_TTL_MS,
  });

  const countBefore = busViewers.size - 1;
  console.log(`[ETA_VIEWER_JOIN] bus=${busId} session=${sessionId.slice(0, 8)} student=${studentId} count=${busViewers.size}`);

  if (countBefore === 0) {
    ETAPollerManager.onViewerJoin(busId, institutionId);
  }

  return sessionId;
}

/**
 * Remove a viewer session (called on best-effort unregister from client).
 * Searches across scopes when institutionId is omitted (e.g. sendBeacon /leave).
 */
function unregisterViewer(busId, sessionId, institutionId = null) {
  const keys = institutionId ? [makeScopeKey(busId, institutionId)] : Array.from(viewers.keys());
  for (const key of keys) {
    const entry = viewers.get(key);
    if (!entry) continue;
    if (entry.busId !== busId && key !== busId) continue;
    if (!entry.sessions.has(sessionId)) continue;
    entry.sessions.delete(sessionId);
    console.log(`[ETA_VIEWER_LEAVE] bus=${entry.busId} session=${sessionId.slice(0, 8)} count=${entry.sessions.size}`);
    if (entry.sessions.size === 0) {
      ETAPollerManager.onViewerLeave(entry.busId, entry.institutionId);
    }
    return;
  }
}

/**
 * Refresh a viewer's TTL — called by the client heartbeat endpoint.
 */
function heartbeat(busId, sessionId, institutionId = null) {
  const key = makeScopeKey(busId, institutionId);
  let entry = viewers.get(key);
  if (!entry && !institutionId) {
    for (const candidate of viewers.values()) {
      if (candidate.busId === busId && candidate.sessions.has(sessionId)) {
        entry = candidate;
        break;
      }
    }
  }
  if (!entry) return false;

  const session = entry.sessions.get(sessionId);
  if (!session) return false;

  const now = Date.now();
  session.lastSeen = now;
  session.expiresAt = now + VIEWER_TTL_MS;
  return true;
}

/**
 * Get current viewer count for a bus.
 */
function getViewerCount(busId, institutionId = null) {
  const key = makeScopeKey(busId, institutionId);
  if (viewers.has(key)) return viewers.get(key).sessions.size;
  return 0;
}

/**
 * Validate that a sessionId belongs to the given student on the given bus.
 */
function validateSession(busId, sessionId, studentId, institutionId = null) {
  const key = makeScopeKey(busId, institutionId);
  const session = viewers.get(key)?.sessions.get(sessionId);
  if (!session) return false;
  if (session.studentId !== studentId) return false;
  if (Date.now() > session.expiresAt) return false;
  return true;
}

/**
 * Background cleanup: evict expired sessions and notify ETAPollerManager.
 */
function cleanupExpired() {
  const now = Date.now();
  for (const [key, entry] of viewers.entries()) {
    const busViewers = entry.sessions;
    const countBefore = busViewers.size;
    for (const [sessionId, session] of busViewers.entries()) {
      if (now > session.expiresAt) {
        busViewers.delete(sessionId);
        console.log(`[ETA_VIEWER_EXPIRED] bus=${entry.busId} session=${sessionId.slice(0, 8)}`);
      }
    }
    const countAfter = busViewers.size;
    if (countBefore > 0 && countAfter === 0) {
      console.log(`[ViewerService] All viewers expired for ${entry.busId} — stopping poller`);
      ETAPollerManager.onViewerLeave(entry.busId, entry.institutionId);
    }
  }
}

/**
 * Get snapshot of all bus viewer counts (optionally scoped to one institution).
 */
function getAllViewerCounts(institutionId = null) {
  const result = {};
  for (const entry of viewers.values()) {
    if (institutionId && entry.institutionId !== institutionId) continue;
    result[entry.busId] = (result[entry.busId] || 0) + entry.sessions.size;
  }
  return result;
}

module.exports = {
  startCleanupInterval,
  registerViewer,
  unregisterViewer,
  heartbeat,
  getViewerCount,
  validateSession,
  getAllViewerCounts,
};
