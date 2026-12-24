/**
 * Session delete — Host half.
 *
 * DSH can archive a Session from the sidebar "..." menu but cannot delete one:
 * archive only adds the id to the Workspace registry's archive set and leaves the
 * stored log on disk. This bundle adds the missing operation on top of the
 * persistence layer's official deletion contract.
 *
 * The Client half asks one owner-only same-origin route to delete a Session. The
 * route confirms the backend can delete, that no work is running and the Session
 * is not open, then takes the Session's write ownership with
 * `sessionPersistence.reserveDeletion` and deletes it through the reservation.
 * The backend removes the stored directory atomically and updates its own
 * bookkeeping, so no path is removed by hand and no layout is assumed.
 *
 * A Session this Host opened keeps its Agent — and that Agent's log writer — for
 * the whole Host lifetime, and `reserveDeletion` refuses a Session an active
 * writer still holds (`SessionAlreadyOwnedError`). DSH exposes no Agent unload
 * API, so the route refuses a live Session instead of deleting a log an Agent
 * still appends to; the user closes the Session, or restarts the Host, first.
 * Any Workspace archive-admission provider that still reports work for the
 * Session (its turn, a subagent descendant, an owned background job, or an active
 * schedule) refuses before the reservation is taken.
 *
 * After the log is gone the route drops the id from the registry's pin and
 * archive sets (both are only bookkeeping: a missing Session is filtered from
 * Workspace membership on the next compose) and emits `api-session/removed`, the
 * Host event its Session Controller already forwards, so every open page drops
 * the row without a reload.
 *
 * This module imports nothing: a locally installed bundle resolves bare
 * specifiers from the profile, so it needs no dependencies.
 *
 * @module @local/session-delete
 */

/** Loader name used in diagnostics. */
export const name = 'session-delete'

/** Services this plugin needs: the exact Fetch route registry and durable Session storage. */
export const inject = ['connection', 'sessionPersistence']

/** Exact route below the shared `/api` channel, called by this bundle's Client half. */
export const DELETE_PATH = '/api/session-delete/delete'

/**
 * Shape of a Session id accepted from the browser. It is also the guard that
 * keeps a hostile or mistaken id from addressing anything outside a session
 * directory: `encodeSegment` leaves every character of this alphabet literal, so
 * a Session's directory basename equals its id for every id this pattern accepts.
 */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

/** Response header shared by every answer: a delete is never cacheable. */
const NO_STORE = { 'cache-control': 'no-store' }

/** Failures this operation reports to the Client as a stable code plus text. */
export class SessionDeleteError extends Error {
  /**
   * @param {string} code - stable failure code the Client localizes.
   * @param {string} message - operator-facing detail.
   */
  constructor(code, message) {
    super(message)
    this.name = 'SessionDeleteError'
    this.code = code
  }
}

/** Ids whose delete is running, so a double click cannot race two deletion sweeps. */
const inFlight = new Set()

/** HTTP status per failure code. */
const STATUS = {
  'bad-request': 400,
  'session-not-found': 404,
  'session-live': 409,
  'session-busy': 409,
  'unsupported-store': 500,
  'already-deleting': 409,
}

/**
 * Is this Session resident in the Harness right now? A resident Session is not
 * necessarily running a turn, but its Agent still holds the log's write handle,
 * so the persistence layer refuses to reserve it for deletion.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {string} sessionId - Session to test.
 * @returns {boolean} whether the Session store or an Agent still holds it.
 */
function isLive(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (sessions !== undefined && sessions.get(sessionId) !== undefined) return true
  const agents = ctx.get('agents')
  return agents !== undefined && agents.get(sessionId) !== undefined
}

/**
 * Ask every Workspace archive-admission provider what still runs for the
 * Session — the same waterfall the archive action consults.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {string} sessionId - Session to test.
 * @returns {Promise<readonly { kind: string }[]>} reported activity families.
 */
async function activityOf(ctx, sessionId) {
  return ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
}

/**
 * Drop the deleted id from the registry's pin and archive bookkeeping. Both
 * writes are idempotent and tolerate an unknown id; a failure is logged rather
 * than reported, because the log is already gone and the entry is harmless.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {string} sessionId - Session that was deleted.
 * @returns {Promise<void>} resolution after both best-effort writes settle.
 */
async function forgetBookkeeping(ctx, sessionId) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return
  for (const method of ['unpinSession', 'unarchiveSession']) {
    try {
      await registry[method](sessionId)
    } catch (error) {
      ctx.logger?.warn?.('session-delete: %s(%s) failed: %s', method, sessionId, error)
    }
  }
}

/**
 * Delete one stored Session permanently through the persistence deletion contract.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context carrying
 *   persistence, the Session store, the Agent registry, the Workspace registry,
 *   and the event bus.
 * @param {unknown} rawSessionId - Session id from the route body.
 * @returns {Promise<{ sessionId: string }>} the deleted Session.
 * @throws {SessionDeleteError} a coded refusal the Client can localize.
 */
export async function deleteStoredSession(ctx, rawSessionId) {
  if (typeof rawSessionId !== 'string' || !SESSION_ID.test(rawSessionId)) {
    throw new SessionDeleteError('bad-request', 'sessionId must be a plain Session id')
  }
  const sessionId = rawSessionId
  if (inFlight.has(sessionId)) {
    throw new SessionDeleteError('already-deleting', `session "${sessionId}" is already being deleted`)
  }
  inFlight.add(sessionId)
  try {
    // Deletion is an optional backend operation; report rather than attempt it.
    let capabilities
    try {
      capabilities = ctx.sessionPersistence.capabilities()
    } catch (error) {
      throw new SessionDeleteError(
        'unsupported-store',
        `the Session storage backend could not be queried: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (capabilities.delete !== true) {
      throw new SessionDeleteError('unsupported-store', 'the Session storage backend cannot delete stored Sessions')
    }
    const snapshot = await ctx.sessionPersistence.stat(sessionId)
    if (snapshot === undefined) {
      throw new SessionDeleteError('session-not-found', `stored session "${sessionId}" was not found`)
    }
    const activity = await activityOf(ctx, sessionId)
    if (activity.length > 0) {
      const families = [...new Set(activity.map(entry => entry.kind))]
      const failure = new SessionDeleteError(
        'session-busy',
        `session "${sessionId}" still has running work (${families.join(', ')}); stop it before deleting the Session`,
      )
      failure.activity = families
      throw failure
    }
    // A live Session's Agent still holds the log's write handle and this Host
    // exposes no Agent unload API, so refuse instead of deleting under a writer.
    if (isLive(ctx, sessionId)) {
      throw new SessionDeleteError(
        'session-live',
        `session "${sessionId}" is open and its Agent still holds the log; this Host has no Session unload API, so close it (or restart the Host) before deleting it`,
      )
    }
    // Take the Session's write ownership, then delete. A writer that appeared
    // since the check above makes the reservation refuse; report it as live.
    let reservation
    try {
      reservation = await ctx.sessionPersistence.reserveDeletion(sessionId)
    } catch (error) {
      if (error?.name === 'SessionAlreadyOwnedError') {
        throw new SessionDeleteError(
          'session-live',
          `session "${sessionId}" was reopened while the delete was being prepared; close it before deleting the Session`,
        )
      }
      throw error
    }
    try {
      await reservation.delete()
    } finally {
      // delete() releases the reservation on success; release() is a no-op
      // afterwards and only matters if delete() threw, freeing the write lock.
      await reservation.release().catch(() => {})
    }
    await forgetBookkeeping(ctx, sessionId)
    ctx.emit('api-session/removed', sessionId)
    ctx.logger?.info?.('session-delete: deleted session "%s"', sessionId)
    return { sessionId }
  } finally {
    inFlight.delete(sessionId)
  }
}

/**
 * Build the route's response for one request.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {Request} request - the exact POST route request.
 * @returns {Promise<Response>} JSON outcome the Client reports.
 */
async function respond(ctx, request) {
  try {
    let body
    try {
      body = await request.json()
    } catch {
      throw new SessionDeleteError('bad-request', 'the request body must be JSON')
    }
    const result = await deleteStoredSession(ctx, body?.sessionId)
    return Response.json({ ok: true, ...result }, { headers: NO_STORE })
  } catch (error) {
    if (error instanceof SessionDeleteError) {
      return Response.json(
        {
          ok: false,
          code: error.code,
          message: error.message,
          ...(Array.isArray(error.activity) ? { activity: error.activity } : {}),
        },
        { status: STATUS[error.code] ?? 500, headers: NO_STORE },
      )
    }
    ctx.logger?.warn?.('session-delete: unexpected failure: %s', error)
    return Response.json(
      { ok: false, code: 'failed', message: error instanceof Error ? error.message : String(error) },
      { status: 500, headers: NO_STORE },
    )
  }
}

/**
 * Register the owner-only delete route and a small read-only Host face other
 * plugins (and a debugging agent) can use to confirm the capability is mounted.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @returns {void}
 */
export function apply(ctx) {
  ctx.effect(() => {
    const disposeRoute = ctx.connection.fetch.register({
      path: DELETE_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => respond(ctx, request),
    })
    const disposeService = ctx.provide('sessionDelete', {
      /** Describe how this composition deletes stored Sessions. */
      status: () => {
        let deleteSupported = false
        try {
          deleteSupported = ctx.sessionPersistence.capabilities().delete === true
        } catch {
          // The backend is not mounted yet; report the capability as unknown.
        }
        return {
          route: DELETE_PATH,
          deleteSupported,
          refuses: [
            'running turn, subagent, job, or schedule',
            'live (open) Session: this Host exposes no Agent unload API',
            'reopened during the delete',
            'backend without a delete capability',
          ],
        }
      },
    })
    return () => {
      disposeService()
      return disposeRoute()
    }
  }, 'session-delete: delete route and Host face')
}