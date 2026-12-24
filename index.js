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
 * is not held by the Host, then takes the Session's write ownership with
 * `sessionPersistence.reserveDeletion` and deletes it through the reservation.
 * The backend removes the stored directory atomically and updates its own
 * bookkeeping, so no path is removed by hand and no layout is assumed.
 *
 * A Session this Host opened keeps its Agent — and that Agent's log writer — for
 * the whole Host lifetime, and `reserveDeletion` refuses a Session an active
 * writer still holds (`SessionAlreadyOwnedError`). DSH exposes no Agent unload
 * API and no Session close operation, and closing the Session's view in a browser
 * releases nothing on the Host: such a Session can only be deleted once the Host
 * restarts and the Session is no longer held. The Client can therefore *mark* a
 * held Session for deletion instead of failing the user's intent: marks live in
 * the JSON KV backend (`session_delete` unit, `pending` table), survive restarts,
 * can be cancelled from the same dialog, and a listing route lets the Client badge
 * every marked Session's sidebar row with a trash glyph. At every Host start — before any
 * Session can be resumed — a sweep deletes each marked Session that is now free
 * through the same reservation contract; a mark whose Session is gone is dropped,
 * and one still held by a writer or running work survives to a later start.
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

/** Services this plugin needs: the exact Fetch route registry, durable Session storage, and the storage hub. */
export const inject = ['connection', 'sessionPersistence', 'storage']

/** Exact route below the shared `/api` channel, called by this bundle's Client half. */
export const DELETE_PATH = '/api/session-delete/delete'

/** Exact route that marks a Session for deletion at the next Host start. */
export const MARK_PATH = '/api/session-delete/mark'

/** Exact route that cancels a pending deletion mark. */
export const UNMARK_PATH = '/api/session-delete/unmark'

/** Exact route that lists the pending deletion marks for the Client's sidebar badges. */
export const MARKS_PATH = '/api/session-delete/marks'

/**
 * Shape of a Session id accepted from the browser. It is also the guard that
 * keeps a hostile or mistaken id from addressing anything outside a session
 * directory: `encodeSegment` leaves every character of this alphabet literal, so
 * a Session's directory basename equals its id for every id this pattern accepts.
 */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

/** Response header shared by every answer: a delete is never cacheable. */
const NO_STORE = { 'cache-control': 'no-store' }

/** KV unit identity of the pending-delete marks; unit and table names must match /^[a-z][a-z0-9_]*$/. */
const UNIT_NAME = 'session_delete'
const UNIT_VERSION = 1
const PENDING_TABLE = 'pending'

/** Retries for the startup sweep when the JSON storage backend is not mounted yet (load order is not contractual). */
const SWEEP_RETRY_DELAYS_MS = [2000, 8000]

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
  'store-unavailable': 500,
}

/**
 * Is this Session resident in the Harness right now? A resident Session is not
 * necessarily running a turn, but its Agent still holds the log's write handle,
 * and this Host exposes no way to release an Agent — only a restart does.
 * @param {any} ctx - Host context carrying the optional Session and Agent registries.
 * @param {string} sessionId - id the caller named.
 * @returns {boolean} whether the Session is resident.
 */
function isLive(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (sessions !== undefined && sessions.get(sessionId) !== undefined) return true
  const agents = ctx.get('agents')
  return agents !== undefined && agents.get(sessionId) !== undefined
}

/**
 * Read the activity families the Workspace archive-admission providers report
 * for this Session. The waterfall carries a base callback that answers with an
 * empty list, so a composition without providers reports nothing; a rejected
 * waterfall or a non-array answer is reported instead of guessed at.
 * @param {any} ctx - Host context carrying the event router.
 * @param {string} sessionId - id the caller named.
 * @returns {Promise<ReadonlyArray<{ kind: string, detail?: string }>>} reported activity.
 * @throws {SessionDeleteError} `session-busy` when the dispatch or an answer fails.
 */
async function activityOf(ctx, sessionId) {
  try {
    const reported = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
    if (!Array.isArray(reported)) {
      throw new SessionDeleteError(
        'session-busy',
        `the Workspace archive-admission registry answered "${typeof reported}" instead of an activity array`,
      )
    }
    return reported.filter(item => item !== null && typeof item === 'object' && typeof item.kind === 'string')
  } catch (error) {
    if (error instanceof SessionDeleteError) throw error
    throw new SessionDeleteError(
      'session-busy',
      `the Workspace archive-admission registry failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * Drop a deleted id from the registry's pin and archive sets and log the result.
 * Both sets are bookkeeping only: a missing Session is filtered from Workspace
 * membership on the next compose, so a failed update self-heals.
 * @param {any} ctx - Host context carrying the optional Workspace registry.
 * @param {string} sessionId - id whose bookkeeping is cleaned.
 * @returns {Promise<void>} once both updates finished or were skipped.
 */
async function forgetBookkeeping(ctx, sessionId) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return
  for (const method of ['unpinSession', 'unarchiveSession']) {
    try {
      await registry[method](sessionId)
    } catch (error) {
      ctx.logger?.warn?.(`session-delete: could not ${method}("${sessionId}"): ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/**
 * Delete one stored Session through the persistence layer's official contract.
 * Every step is checked against what the running Host reports, so no path is
 * guessed and no live writer is raced.
 * @param {any} ctx - Host context carrying `sessionPersistence`, the optional registries, and the router.
 * @param {string} rawSessionId - id the caller named.
 * @param {{ isMarked: (id: string) => boolean, unmarkBestEffort: (ctx: any, id: string) => Promise<void> }} [store] - the pending-delete mark store; a successful delete clears the id's mark.
 * @returns {Promise<{ sessionId: string }>} the deleted id.
 * @throws {SessionDeleteError} with a stable code the Client localizes.
 */
export async function deleteStoredSession(ctx, rawSessionId, store) {
  if (typeof rawSessionId !== 'string' || !SESSION_ID.test(rawSessionId)) {
    throw new SessionDeleteError('bad-request', 'sessionId must be a plain Session id')
  }
  const sessionId = rawSessionId
  if (inFlight.has(sessionId)) {
    throw new SessionDeleteError('already-deleting', `session "${sessionId}" is already being deleted`)
  }
  inFlight.add(sessionId)
  try {
    let capabilities
    try {
      capabilities = ctx.sessionPersistence.capabilities()
    } catch (error) {
      throw new SessionDeleteError(
        'unsupported-store',
        `the mounted session backend reports no capabilities: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (capabilities.delete !== true) {
      throw new SessionDeleteError(
        'unsupported-store',
        'the mounted session backend cannot delete stored Sessions; only JSONL stores are supported',
      )
    }
    const snapshot = await ctx.sessionPersistence.stat(sessionId)
    if (snapshot === undefined) {
      throw new SessionDeleteError('session-not-found', `stored session "${sessionId}" was not found`)
    }
    const activity = await activityOf(ctx, sessionId)
    if (activity.length > 0) {
      const failure = new SessionDeleteError(
        'session-busy',
        `session "${sessionId}" still has work the Host sees: ${activity.map(item => item.kind).join(', ')}`,
      )
      failure.activity = activity
      throw failure
    }
    // A live Session's Agent still holds the log's write handle, and this Host
    // exposes no Agent unload or Session close API: closing the Session's view
    // in a browser releases nothing here. The reservation would refuse the id
    // anyway (`SessionAlreadyOwnedError`), so the route refuses it up front with
    // the mark state attached — the Client offers "delete at the next start"
    // instead of failing the user's intent.
    if (isLive(ctx, sessionId)) {
      const failure = new SessionDeleteError(
        'session-live',
        `session "${sessionId}" is held by this Host: its Agent still holds the log's write handle and DSH has no Session unload or close API, so it can only be deleted after the Host restarts`,
      )
      failure.marked = store !== undefined && store.isMarked(sessionId)
      throw failure
    }
    let reservation
    try {
      reservation = await ctx.sessionPersistence.reserveDeletion(sessionId)
    } catch (error) {
      // The Session passed every check above and then acquired a writer — it was
      // reopened while the delete was being prepared. The reservation refuses
      // the id; report the same stable code as the up-front liveness check.
      if (error instanceof Error && error.name === 'SessionAlreadyOwnedError') {
        throw new SessionDeleteError(
          'session-live',
          `session "${sessionId}" was reopened while the delete was being prepared, so its writer owns the log again`,
        )
      }
      throw error
    }
    try {
      await reservation.delete()
    } catch (error) {
      await reservation.release().catch(() => {})
      throw error
    }
    await forgetBookkeeping(ctx, sessionId)
    ctx.emit('api-session/removed', sessionId)
    // The log is gone; a stale mark would only meet `session-not-found` at the
    // next start, which drops it. Persisting the clear is best effort here.
    if (store !== undefined) await store.unmarkBestEffort(ctx, sessionId)
    ctx.logger?.info?.('session-delete: deleted session "%s"', sessionId)
    return { sessionId }
  } finally {
    inFlight.delete(sessionId)
  }
}

/**
 * Mark one stored Session for deletion at the next Host start. The mark is
 * durable (JSON KV) and survives restarts; the startup sweep deletes the Session
 * once the Host no longer holds it. Marking a Session this Host already holds is
 * the point: DSH releases no Agent until a restart, so an immediate delete can
 * only be refused.
 * @param {any} ctx - Host context carrying `sessionPersistence`.
 * @param {string} rawSessionId - id the caller named.
 * @param {any} store - the pending-delete mark store.
 * @returns {Promise<{ sessionId: string, marked: true, markedAt: number, already?: true }>} the mark state.
 * @throws {SessionDeleteError} with a stable code the Client localizes.
 */
export async function markSessionForDeletion(ctx, rawSessionId, store) {
  if (typeof rawSessionId !== 'string' || !SESSION_ID.test(rawSessionId)) {
    throw new SessionDeleteError('bad-request', 'sessionId must be a plain Session id')
  }
  const sessionId = rawSessionId
  if (inFlight.has(sessionId)) {
    throw new SessionDeleteError('already-deleting', `session "${sessionId}" is already being deleted`)
  }
  let capabilities
  try {
    capabilities = ctx.sessionPersistence.capabilities()
  } catch (error) {
    throw new SessionDeleteError(
      'unsupported-store',
      `the mounted session backend reports no capabilities: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (capabilities.delete !== true) {
    throw new SessionDeleteError(
      'unsupported-store',
      'the mounted session backend cannot delete stored Sessions; only JSONL stores are supported',
    )
  }
  const snapshot = await ctx.sessionPersistence.stat(sessionId)
  if (snapshot === undefined) {
    throw new SessionDeleteError('session-not-found', `stored session "${sessionId}" was not found`)
  }
  if (store.isMarked(sessionId)) {
    return { sessionId, marked: true, markedAt: store.markedAt(sessionId), already: true }
  }
  const markedAt = Date.now()
  await store.mark(ctx, sessionId, markedAt)
  ctx.logger?.info?.('session-delete: marked session "%s" for deletion at the next start', sessionId)
  return { sessionId, marked: true, markedAt }
}

/**
 * Cancel one pending deletion mark. Idempotent: an unmarked id reports `marked:
 * false` without touching storage.
 * @param {any} ctx - Host context carrying the router (unused) and logger.
 * @param {string} rawSessionId - id the caller named.
 * @param {any} store - the pending-delete mark store.
 * @returns {Promise<{ sessionId: string, marked: false }>} the cleared state.
 * @throws {SessionDeleteError} `bad-request` or `store-unavailable`.
 */
export async function unmarkSession(ctx, rawSessionId, store) {
  if (typeof rawSessionId !== 'string' || !SESSION_ID.test(rawSessionId)) {
    throw new SessionDeleteError('bad-request', 'sessionId must be a plain Session id')
  }
  const sessionId = rawSessionId
  if (!store.isMarked(sessionId)) return { sessionId, marked: false }
  await store.unmark(ctx, sessionId)
  ctx.logger?.info?.('session-delete: cancelled the deletion mark for session "%s"', sessionId)
  return { sessionId, marked: false }
}

/**
 * List every pending deletion mark for the Client's sidebar row badges. Read-only
 * and id-agnostic; it opens the store best-effort first, so a page that loads
 * while the JSON backend is still mounting still reports the persisted marks, and
 * a backend that never comes up simply reports what memory holds.
 * @param {any} ctx - Host context carrying the storage hub.
 * @param {any} store - the pending-delete mark store.
 * @returns {Promise<{ marks: Array<{ sessionId: string, markedAt: number | undefined }> }>} every mark.
 */
export async function listPendingMarks(ctx, store) {
  try {
    await store.open?.(ctx)
  } catch {
    // Badges are best-effort: report what memory holds when the backend is not up yet.
  }
  return {
    marks: [...store.all()].map(sessionId => ({ sessionId, markedAt: store.markedAt(sessionId) })),
  }
}

/**
 * Delete every marked Session this Host no longer holds, at start. Runs before
 * any Session can be resumed, so a mark is only ever acted on while the Session
 * is closed in the Host sense — no writer, no Agent, no running work. Each mark
 * is independent: a Session still held (or still working) keeps its mark for a
 * later start, a missing Session's mark is dropped, and a successful delete
 * clears its own mark through `deleteStoredSession`.
 * @param {any} ctx - Host context passed to each delete.
 * @param {{ all: () => Iterable<string>, unmarkBestEffort: (ctx: any, id: string) => Promise<void> }} store - the mark store.
 * @returns {Promise<{ deleted: string[], kept: string[], dropped: string[] }>} what happened per mark.
 */
export async function sweepPendingDeletions(ctx, store) {
  const report = { deleted: [], kept: [], dropped: [] }
  for (const sessionId of store.all()) {
    if (inFlight.has(sessionId)) {
      // A delete is running for this id right now; it clears the mark itself.
      report.kept.push(sessionId)
      continue
    }
    try {
      await deleteStoredSession(ctx, sessionId, store)
      report.deleted.push(sessionId)
    } catch (error) {
      if (error instanceof SessionDeleteError && error.code === 'session-not-found') {
        // The stored Session is already gone; the mark has nothing left to do.
        await store.unmarkBestEffort(ctx, sessionId)
        report.dropped.push(sessionId)
        ctx.logger?.info?.('session-delete: dropped the mark for missing session "%s"', sessionId)
      } else {
        report.kept.push(sessionId)
        ctx.logger?.warn?.(
          'session-delete: kept the deletion mark for session "%s": %s',
          sessionId,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
  }
  return report
}

/**
 * Durable pending-delete marks: the in-memory map is always authoritative for
 * reads, and every mutation is persisted through the JSON KV backend first so a
 * mark can never exist in memory only. Marks are keyed by Session id and hold
 * the mark time; the unit opens lazily and failures surface as coded errors.
 */
export class PendingDeleteStore {
  constructor() {
    /** @type {Map<string, number>} sessionId -> markedAt. */
    this.marks = new Map()
    /** @type {Promise<any>|null} */
    this.unit = null
  }

  /**
   * Open the KV unit and hydrate the map, unless it is already open.
   * @param {any} ctx - Host context carrying the storage hub.
   * @returns {Promise<void>} once the unit serves reads and writes.
   * @throws {Error} when the JSON backend or the unit cannot be opened.
   */
  async open(ctx) {
    if (this.unit !== null) return
    const backend = ctx.storage.backend.get('json')
    const unit = await backend.kv.open({
      name: UNIT_NAME,
      version: UNIT_VERSION,
      tables: [PENDING_TABLE],
      hasGlobal: false,
    })
    const loaded = await unit.loadAll()
    const table = loaded.tables[PENDING_TABLE] ?? {}
    for (const [id, raw] of Object.entries(table)) {
      if (!SESSION_ID.test(id)) continue
      const markedAt = raw !== null && typeof raw === 'object' ? Number(/** @type {{ markedAt?: unknown }} */ (raw).markedAt) : Number.NaN
      if (Number.isFinite(markedAt) && markedAt > 0) this.marks.set(id, markedAt)
    }
    this.unit = unit
  }

  /**
   * @param {string} id - Session id.
   * @returns {boolean} whether the id carries a pending mark.
   */
  isMarked(id) {
    return this.marks.has(id)
  }

  /**
   * @param {string} id - Session id.
   * @returns {number|undefined} the mark time, when marked.
   */
  markedAt(id) {
    return this.marks.get(id)
  }

  /**
   * @returns {Iterable<string>} every marked id.
   */
  all() {
    return [...this.marks.keys()]
  }

  /**
   * Persist one mark, then record it in memory. A persistence failure leaves
   * the map untouched and rejects, so a mark is never memory-only.
   * @param {any} ctx - Host context carrying the storage hub.
   * @param {string} id - Session id.
   * @param {number} markedAt - mark time in epoch milliseconds.
   * @returns {Promise<void>} once durable.
   * @throws {SessionDeleteError} `store-unavailable` when the unit cannot serve the write.
   */
  async mark(ctx, id, markedAt) {
    try {
      if (this.unit === null) await this.open(ctx)
      await /** @type {any} */ (this.unit).putRecord(PENDING_TABLE, id, { version: UNIT_VERSION, markedAt })
    } catch (error) {
      throw new SessionDeleteError(
        'store-unavailable',
        `the deletion mark could not be stored: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    this.marks.set(id, markedAt)
  }

  /**
   * Persist one mark's removal, then drop it from memory. A persistence failure
   * leaves the mark in place and rejects, so a cancelled mark can never come
   * back at the next start.
   * @param {any} ctx - Host context carrying the storage hub.
   * @param {string} id - Session id.
   * @returns {Promise<void>} once durable.
   * @throws {SessionDeleteError} `store-unavailable` when the unit cannot serve the write.
   */
  async unmark(ctx, id) {
    try {
      if (this.unit === null) await this.open(ctx)
      await /** @type {any} */ (this.unit).deleteRecord(PENDING_TABLE, id)
    } catch (error) {
      throw new SessionDeleteError(
        'store-unavailable',
        `the deletion mark could not be cleared: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    this.marks.delete(id)
  }

  /**
   * Best-effort variant for cleanup after a delete already succeeded: a failed
   * clear only means the next start's sweep meets `session-not-found` and drops
   * the stale mark itself.
   * @param {any} ctx - Host context carrying the storage hub.
   * @param {string} id - Session id.
   * @returns {Promise<void>} always resolves.
   */
  async unmarkBestEffort(ctx, id) {
    try {
      await this.unmark(ctx, id)
    } catch (error) {
      ctx.logger?.warn?.(
        'session-delete: could not clear the deletion mark for session "%s": %s',
        id,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  /**
   * Close the unit, if open. Idempotent.
   * @returns {Promise<void>} once the medium is released.
   */
  async close() {
    const unit = this.unit
    this.unit = null
    if (unit === null) return
    await unit.close()
  }
}

/**
 * Build one JSON answer for a successful route call.
 * @param {object} payload - the route's result fields.
 * @returns {Response} the no-store JSON answer.
 */
function ok(payload) {
  return Response.json({ ok: true, ...payload }, { headers: NO_STORE })
}

/**
 * Answer one route call, mapping coded failures to their status and payload.
 * @param {any} ctx - Host context carrying the logger.
 * @param {{ json: () => Promise<any> }} request - the buffered body.
 * @param {(ctx: any, sessionId: unknown) => Promise<object>} operation - the route operation.
 * @returns {Promise<Response>} the JSON answer.
 */
async function respond(ctx, request, operation) {
  try {
    let body
    try {
      body = await request.json()
    } catch {
      throw new SessionDeleteError('bad-request', 'the request body must be JSON')
    }
    return ok(await operation(ctx, body?.sessionId))
  } catch (error) {
    if (error instanceof SessionDeleteError) {
      const payload = {
        ok: false,
        code: error.code,
        message: error.message,
        ...(Array.isArray(/** @type {{ activity?: unknown }} */ (error).activity)
          ? { activity: /** @type {{ activity: unknown }} */ (error).activity }
          : {}),
        ...(typeof /** @type {{ marked?: unknown }} */ (error).marked === 'boolean'
          ? { marked: /** @type {{ marked: boolean }} */ (error).marked }
          : {}),
      }
      return Response.json(payload, { status: STATUS[error.code] ?? 500, headers: NO_STORE })
    }
    const message = error instanceof Error ? error.message : String(error)
    ctx.logger?.warn?.('session-delete: unexpected route failure: %s', message)
    return Response.json({ ok: false, code: 'failed', message }, { status: 500, headers: NO_STORE })
  }
}

/**
 * Mount the routes, the Host service face, and the startup sweep.
 * @param {any} ctx - Cordis context carrying the injected services.
 * @returns {void}
 */
export function apply(ctx) {
  ctx.effect(() => {
    const store = new PendingDeleteStore()
    let disposed = false
    const timers = new Set()
    const disposeDelete = ctx.connection.fetch.register({
      path: DELETE_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => respond(ctx, request, (hostCtx, sessionId) => deleteStoredSession(hostCtx, sessionId, store)),
    })
    const disposeMark = ctx.connection.fetch.register({
      path: MARK_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => respond(ctx, request, (hostCtx, sessionId) => markSessionForDeletion(hostCtx, sessionId, store)),
    })
    const disposeUnmark = ctx.connection.fetch.register({
      path: UNMARK_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => respond(ctx, request, (hostCtx, sessionId) => unmarkSession(hostCtx, sessionId, store)),
    })
    const disposeMarks = ctx.connection.fetch.register({
      path: MARKS_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => respond(ctx, request, hostCtx => listPendingMarks(hostCtx, store)),
    })
    const disposeService = ctx.provide('sessionDelete', {
      /** Describe how this composition deletes stored Sessions and marks pending ones. */
      status: () => {
        let deleteSupported = false
        try {
          deleteSupported = ctx.sessionPersistence.capabilities().delete === true
        } catch {
          // The backend is not mounted yet; report the capability as unknown.
        }
        return {
          route: DELETE_PATH,
          markRoute: MARK_PATH,
          unmarkRoute: UNMARK_PATH,
          marksRoute: MARKS_PATH,
          deleteSupported,
          refuses: [
            'running turn, subagent, job, or schedule',
            'held (live) Session: this Host exposes no Agent unload or Session close API',
            'reopened during the delete',
            'backend without a delete capability',
          ],
          marks: () => [...store.all()].map(sessionId => ({ sessionId, markedAt: store.markedAt(sessionId) })),
        }
      },
    })
    // The startup sweep: open the mark store (retrying while the JSON backend
    // mounts) and delete every marked Session the Host no longer holds. This
    // runs at plugin load, before any client can resume a Session, so a mark is
    // only ever acted on while the Session is closed in the Host sense.
    const attempt = (retriesLeft) => {
      void (async () => {
        try {
          await store.open(ctx)
        } catch (error) {
          if (disposed) return
          if (retriesLeft > 0) {
            const delay = SWEEP_RETRY_DELAYS_MS[SWEEP_RETRY_DELAYS_MS.length - retriesLeft] ?? 0
            ctx.logger?.warn?.(
              'session-delete: the pending-delete store is not available yet (%s); retrying in %dms',
              error instanceof Error ? error.message : String(error),
              delay,
            )
            const timer = setTimeout(() => {
              timers.delete(timer)
              attempt(retriesLeft - 1)
            }, delay)
            timers.add(timer)
            return
          }
          ctx.logger?.warn?.(
            'session-delete: could not open the pending-delete store; marked Sessions stay for a later start (%s)',
            error instanceof Error ? error.message : String(error),
          )
          return
        }
        if (disposed) return
        try {
          const report = await sweepPendingDeletions(ctx, store)
          if (report.deleted.length > 0 || report.dropped.length > 0 || report.kept.length > 0) {
            ctx.logger?.info?.(
              'session-delete: startup sweep deleted %d, dropped %d, kept %d marked Session(s)',
              report.deleted.length,
              report.dropped.length,
              report.kept.length,
            )
          }
        } catch (error) {
          ctx.logger?.warn?.('session-delete: the startup sweep failed: %s', error instanceof Error ? error.message : String(error))
        }
      })()
    }
    attempt(SWEEP_RETRY_DELAYS_MS.length)
    return async () => {
      disposed = true
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      disposeService()
      disposeMark()
      disposeUnmark()
      disposeMarks()
      const disposedRoute = disposeDelete()
      await store.close().catch((error) => {
        ctx.logger?.warn?.('session-delete: could not close the pending-delete store: %s', error instanceof Error ? error.message : String(error))
      })
      return disposedRoute()
    }
  }, 'session-delete: delete routes, pending-delete store, and startup sweep')
}
