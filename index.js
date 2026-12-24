/**
 * Session delete — Host half.
 *
 * DSH can archive a Session from the sidebar "..." menu but cannot delete one:
 * archive only adds the id to the Workspace registry's archive set and leaves the
 * stored log on disk. This bundle adds the missing operation.
 *
 * The Client half asks one owner-only same-origin route to delete a Session. The
 * route resolves the Session's stored artifact through `sessionPersistence.stat`
 * and removes the JSONL Session directory that holds it, because no persistence
 * backend exposes a delete operation.
 *
 * A Session this Host opened keeps its Agent — and that Agent's log writer — for
 * the whole Host lifetime, so unlinking the log under it would only let a later
 * append recreate a partial Session. The route therefore unloads the exact
 * Agent first through `sessionController.unloadSession`: the write handle
 * closes, the Session leaves the store, and the durable log stays untouched, so
 * an open page can resume the same history afterwards. The unload is refused —
 * and the delete with it — while a turn runs or while another owner holds the
 * Agent. Any Workspace archive-admission provider that still reports work for
 * the Session (its turn, a subagent descendant, an owned background job, or an
 * active schedule) refuses before anything is unloaded.
 *
 * After the log is gone the route drops the id from the registry's pin and
 * archive sets (both are only bookkeeping: a missing Session is filtered from
 * Workspace membership on the next compose) and emits `api-session/removed`, the
 * Host event its Session Controller already forwards, so every open page drops
 * the row without a reload.
 *
 * Only `node:*` is imported: a locally installed bundle resolves bare specifiers
 * from the profile, so this package needs no dependencies.
 *
 * @module @local/session-delete
 */

import { rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute } from 'node:path'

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

/** Ids whose delete is running, so a double click cannot race two unlinking sweeps. */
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
 * Resolve what to remove for one stored Session.
 *
 * The JSONL backend keeps one directory per Session named after the encoded id,
 * holding every format generation and the lock file. Removing that directory is
 * the only complete delete. A backend whose location does not sit in such a
 * directory is handled by removing just the artifact; that fallback never
 * removes a directory this plugin cannot attribute to the Session.
 *
 * @param {string} artifactPath - `sessionPersistence.stat().location.path`.
 * @param {string} sessionId - the validated Session id.
 * @returns {{ readonly path: string, readonly directory: boolean }} removal target.
 */
export function removalTarget(artifactPath, sessionId) {
  if (typeof artifactPath !== 'string' || artifactPath === '' || !isAbsolute(artifactPath)) {
    throw new SessionDeleteError('unsupported-store', 'the stored Session has no absolute artifact path')
  }
  const directory = dirname(artifactPath)
  if (basename(directory) === sessionId) return { path: directory, directory: true }
  return { path: artifactPath, directory: false }
}

/**
 * Is this Session resident in the Harness right now? A resident Session is not
 * necessarily running a turn, but its Agent still holds the log's write handle,
 * so deleting the file under it would let a later append recreate a partial
 * Session.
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
 * Ask the Host to unload the Session's live Agent, which releases the log's
 * write handle and removes the Session from the store. The capability is
 * optional: a Host without it refuses a live Session as before instead of
 * unlinking a log an Agent still appends to.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {string} sessionId - Session whose Agent should be unloaded.
 * @returns {Promise<'unloaded' | 'not-live' | 'running' | 'not-owned' | 'unavailable'>} unload outcome.
 */
async function unloadAgent(ctx, sessionId) {
  const controller = ctx.get('sessionController')
  if (controller === undefined || typeof controller.unloadSession !== 'function') {
    return isLive(ctx, sessionId) ? 'unavailable' : 'not-live'
  }
  const outcome = await controller.unloadSession(sessionId)
  return outcome === 'unloaded' || outcome === 'not-live' || outcome === 'running' || outcome === 'not-owned'
    ? outcome
    : 'not-owned'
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
 * Delete one stored Session permanently.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context carrying persistence, the Session
 *   store, the Agent registry, the Session Controller (Agent unload), the
 *   Workspace registry, and the event bus.
 * @param {unknown} rawSessionId - Session id from the route body.
 * @returns {Promise<{ sessionId: string, path: string, directory: boolean }>} the removed target.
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
    const snapshot = await ctx.sessionPersistence.stat(sessionId)
    if (snapshot === undefined) {
      throw new SessionDeleteError('session-not-found', `stored session "${sessionId}" was not found`)
    }
    const location = snapshot.location
    if (location === undefined || location.kind !== 'jsonl') {
      throw new SessionDeleteError(
        'unsupported-store',
        `session "${sessionId}" is stored by the "${location?.kind ?? 'unknown'}" backend; this plugin deletes JSONL stores only`,
      )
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
    const unload = await unloadAgent(ctx, sessionId)
    if (unload === 'running') {
      throw new SessionDeleteError(
        'session-busy',
        `session "${sessionId}" started a turn while the delete was prepared; stop it before deleting the Session`,
      )
    }
    if (unload === 'not-owned') {
      throw new SessionDeleteError(
        'session-live',
        `session "${sessionId}" runs an Agent another owner holds; close it before deleting the Session`,
      )
    }
    if (unload === 'unavailable') {
      throw new SessionDeleteError(
        'session-live',
        `this Host exposes no Session unload capability, so a live Agent still holds the log of "${sessionId}"; restart the Host before deleting it`,
      )
    }
    const target = removalTarget(location.path, sessionId)
    // Re-check immediately before the unlink: a page may have reopened the
    // Session while the unload ran, and its new Agent could recreate a partial
    // log under a path this request is about to remove.
    if (isLive(ctx, sessionId)) {
      throw new SessionDeleteError(
        'session-live',
        `session "${sessionId}" was reopened while the delete was being prepared; open another Session before deleting it`,
      )
    }
    await rm(target.path, { recursive: target.directory, force: true })
    await forgetBookkeeping(ctx, sessionId)
    ctx.emit('api-session/removed', sessionId)
    ctx.logger?.info?.('session-delete: deleted session "%s" (%s)', sessionId, target.path)
    return { sessionId, path: target.path, directory: target.directory }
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
      status: () => ({
        route: DELETE_PATH,
        supportedBackends: ['jsonl'],
        unloads: typeof ctx.get('sessionController')?.unloadSession === 'function',
        refuses: [
          'running turn, subagent, job, or schedule',
          'unload refused: running turn or an Agent another owner holds',
          'reopened during the delete',
          'non-JSONL store',
        ],
      }),
    })
    return () => {
      disposeService()
      return disposeRoute()
    }
  }, 'session-delete: delete route and Host face')
}
