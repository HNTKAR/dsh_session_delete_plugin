/**
 * Host-side deletion-logic tests for the session-delete bundle.
 *
 * These run without a Harness: each test builds a small context that answers the
 * Service and Event points `deleteStoredSession` reads, including the persistence
 * deletion contract (`capabilities`, `stat`, `reserveDeletion`). The backend owns
 * the stored directory, so no filesystem layout is needed here.
 * `node --test test/delete.test.mjs`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deleteStoredSession, SessionDeleteError } from '../index.js'

/** A stable Session id for the tests. */
const ID = 'session-11111111-2222-3333-4444-555555555555'

/**
 * Build a context the deletion path accepts.
 * @param {object} options - behavior overrides.
 * @param {string} options.sessionId - Session the store knows.
 * @param {boolean} [options.stored] - whether the store has a snapshot for the id.
 * @param {boolean} [options.live] - whether the Session store or Agent registry holds it.
 * @param {{ delete: boolean }} [options.capabilities] - what the backend reports.
 * @param {unknown} [options.capabilitiesError] - thrown by capabilities() instead of returning.
 * @param {unknown} [options.reserveError] - thrown by reserveDeletion() instead of reserving.
 * @param {boolean} [options.deleteFails] - whether reservation.delete() rejects.
 * @param {readonly object[]} [options.activity] - archive-admission activity.
 * @param {object} [options.registry] - Workspace registry face.
 * @returns {{ ctx: any, emitted: Array<[string, string]>, state: { deleted: boolean, released: number } }} fake Host context.
 */
function fakeContext({
  sessionId, stored = true, live = false, capabilities = { delete: true },
  capabilitiesError, reserveError, deleteFails = false, activity = [], registry,
}) {
  const emitted = []
  const state = { deleted: false, released: 0 }
  let resident = live
  return {
    ctx: {
      sessionPersistence: {
        capabilities: () => {
          if (capabilitiesError !== undefined) throw capabilitiesError
          return capabilities
        },
        stat: async id => id !== sessionId || !stored ? undefined : {
          header: { id },
          revision: 'revision',
          location: { kind: 'jsonl', path: `/sessions/${id}/session.jsonl` },
        },
        reserveDeletion: async id => {
          if (reserveError !== undefined) throw reserveError
          if (resident) {
            // Mirror the real backend: a live writer makes the reservation refuse.
            const error = new Error(`session "${id}" is already owned by an active write handle`)
            error.name = 'SessionAlreadyOwnedError'
            throw error
          }
          return {
            delete: async () => {
              if (deleteFails) throw new Error('rename failed')
              state.deleted = true
            },
            release: async () => { state.released += 1 },
          }
        },
      },
      get(name) {
        if (name === 'sessions') return { get: id => resident && id === sessionId ? {} : undefined }
        if (name === 'agents') return { get: () => undefined }
        if (name === 'workspaceRegistry') return registry
        return undefined
      },
      waterfall: async () => activity,
      emit: (type, id) => { emitted.push([type, id]) },
      logger: { info() {}, warn() {} },
    },
    emitted,
    state,
  }
}

test('deletes a stored Session through the reservation and emits the removal event', async () => {
  const registryCalls = []
  const { ctx, emitted, state } = fakeContext({
    sessionId: ID,
    registry: {
      unpinSession: async sessionId => { registryCalls.push(['unpin', sessionId]) },
      unarchiveSession: async sessionId => { registryCalls.push(['unarchive', sessionId]) },
    },
  })
  const result = await deleteStoredSession(ctx, ID)
  assert.deepEqual(result, { sessionId: ID })
  assert.equal(state.deleted, true)
  assert.deepEqual(registryCalls, [['unpin', ID], ['unarchive', ID]])
  assert.deepEqual(emitted, [['api-session/removed', ID]])
})

test('refuses a live Session and never reserves it', async () => {
  const { ctx, state } = fakeContext({ sessionId: ID, live: true })
  await assert.rejects(deleteStoredSession(ctx, ID), (error) => {
    assert.equal(error instanceof SessionDeleteError, true)
    assert.equal(error.code, 'session-live')
    return true
  })
  assert.equal(state.deleted, false)
})

test('refuses a Session whose work is still running', async () => {
  const { ctx, state } = fakeContext({ sessionId: ID, activity: [{ kind: 'turn' }, { kind: 'schedule' }, { kind: 'turn' }] })
  await assert.rejects(deleteStoredSession(ctx, ID), (error) => {
    assert.match(error.message, /running work \(turn, schedule\)/)
    assert.deepEqual(error.activity, ['turn', 'schedule'])
    return true
  })
  assert.equal(state.deleted, false)
})

test('refuses a backend without the delete capability', async () => {
  const { ctx, state } = fakeContext({ sessionId: ID, capabilities: { delete: false } })
  await assert.rejects(deleteStoredSession(ctx, ID), (error) => {
    assert.equal(error.code, 'unsupported-store')
    return true
  })
  assert.equal(state.deleted, false)
})

test('reports a backend whose capabilities cannot be read', async () => {
  const { ctx } = fakeContext({ sessionId: ID, capabilitiesError: new Error('backend absent') })
  await assert.rejects(deleteStoredSession(ctx, ID), (error) => {
    assert.equal(error.code, 'unsupported-store')
    assert.match(error.message, /backend absent/)
    return true
  })
})

test('refuses an id that is not a plain Session id', async () => {
  const { ctx } = fakeContext({ sessionId: 'x' })
  for (const id of ['../x', '/etc/passwd', 'a/b', '', 'session id', '~root']) {
    await assert.rejects(deleteStoredSession(ctx, id), (error) => {
      assert.equal(error.code, 'bad-request')
      return true
    })
  }
})

test('reports a Session that is not stored', async () => {
  const { ctx } = fakeContext({ sessionId: 'session-gone', stored: false })
  await assert.rejects(deleteStoredSession(ctx, 'session-gone'), (error) => {
    assert.equal(error.code, 'session-not-found')
    return true
  })
})

test('reports a Session reopened while the delete was prepared as live', async () => {
  // A writer that appeared after the liveness check makes the reservation refuse.
  const reserveError = new Error(`session "${ID}" is already owned by an active write handle`)
  reserveError.name = 'SessionAlreadyOwnedError'
  const { ctx } = fakeContext({ sessionId: ID, reserveError })
  await assert.rejects(deleteStoredSession(ctx, ID), (error) => {
    assert.equal(error.code, 'session-live')
    assert.match(error.message, /reopened/)
    return true
  })
})

test('releases the reservation when the deletion itself fails', async () => {
  const { ctx, state } = fakeContext({ sessionId: ID, deleteFails: true })
  await assert.rejects(deleteStoredSession(ctx, ID), /rename failed/)
  assert.equal(state.deleted, false)
  assert.equal(state.released, 1)
})

test('reports an already-deleting Session', async () => {
  const { ctx } = fakeContext({ sessionId: ID })
  const first = deleteStoredSession(ctx, ID)
  // The second call races the first while it is still in flight.
  await assert.rejects(deleteStoredSession(ctx, ID), (error) => {
    assert.equal(error.code, 'already-deleting')
    return true
  })
  await first
})