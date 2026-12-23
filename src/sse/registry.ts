/**
 * Registry of live SSE responses (#904).
 *
 * Mirrors the WebSocket connection registry in src/ws/server.ts so the two
 * request-driven transports share the same guarantees:
 *   - a per-authenticated-viewer concurrency cap
 *     (`config.websocket.maxConnectionsPerUser`) enforced before headers go out
 *   - an immediate revoke hook: session revocation, anomaly handling and
 *     account recovery call `closeUserSockets`, which also drains matching
 *     SSE responses instead of waiting for the periodic session recheck.
 */

export interface SseConnectionHandle {
  /** Identity that authenticated the request (cap is keyed on this). */
  viewerUserId: string
  /** Stream this response is bound to (own user or a permitted child). */
  streamUserId: string
  /** Emit a terminal event if possible, clean up, and end the response. */
  close: (reason: string) => void
}

const connections = new Set<SseConnectionHandle>()

/** Register a live SSE response. Returns the unregister callback for cleanup. */
export function registerSseConnection(handle: SseConnectionHandle): () => void {
  connections.add(handle)
  return () => {
    connections.delete(handle)
  }
}

/** How many open SSE streams this authenticated viewer currently holds. */
export function countSseConnectionsFor(viewerUserId: string): number {
  let count = 0
  for (const connection of connections) {
    if (connection.viewerUserId === viewerUserId) count++
  }
  return count
}

/**
 * Close every SSE response bound to a revoked user or viewing that user's
 * stream. Returns how many were closed.
 */
export function closeUserSseConnections(
  userId: string,
  reason: string
): number {
  let closed = 0
  // Snapshot: close() runs cleanup, which unregisters the handle.
  for (const connection of Array.from(connections)) {
    if (
      connection.streamUserId !== userId &&
      connection.viewerUserId !== userId
    ) {
      continue
    }
    try {
      connection.close(reason)
      closed++
    } catch {
      // A broken response must not stop the remaining revocations.
      connections.delete(connection)
    }
  }
  return closed
}

/** Live SSE response count — used by the closeUserSockets log and tests. */
export function getSseConnectionCount(): number {
  return connections.size
}

/** Test helper: forget every registration. */
export function resetSseConnectionsForTests(): void {
  connections.clear()
}
