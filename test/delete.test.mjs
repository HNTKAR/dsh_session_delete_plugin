/**
 * Host-side deletion-logic tests for the session-delete bundle.
 *
 * These run without a Harness: each test builds a small context that answers the
 * Service and Event points `deleteStoredSession`, `markSessionForDeletion`,
 * `unmarkSession`, and `sweepPendingDeletions` read, including the persistence
 * deletion contract (`capabilities`, `stat`, `reserveDeletion`) and the JSON KV
 * storage hub the pending-delete marks persist through. The backend owns the
 * stored directory, so no filesystem layout is needed here.
 * `node --test test/delete.test.mjs`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  deleteStoredSession,
  markSessionForDeletion,
  unmarkSession,
  listPendingMarks,
  sweepPendingDeletions,
  PendingDeleteStore,
  SessionDeleteError,
} from '../index.js'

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

/**
 * Build the mark-store face the route functions and the sweep use, backed by a
 * plain Map so tests can assert on marks and clears.
 * @param {readonly string[]} [initial] - ids that start marked.
 * @returns {{ isMarked: (id: string) => boolean, markedAt: (id: string) => number|undefined, all: () => string[], mark: Function, unmark: Function, unmarkBestEffort: Function, marks: Map<string, number>, cleared: string[] }} fake store.
 */
function fakeStore(initial = []) {
  const marks = new Map(initial.map(id => [id, 1000]))
  const cleared = []
  return {
    marks,
    cleared,
    isMarked: id => marks.has(id),
    markedAt: id => marks.get(id),
    all: () => [...marks.keys()],
    mark: async (_ctx, id, markedAt) => { marks.set(id, markedAt) },
    unmark: async (_ctx, id) => { marks.delete(id); cleared.push(id) },
    unmarkBestEffort: async (_ctx, id) => { marks.delete(id); cleared.push(id) },
  }
}

/**
 * Build a context whose `storage` hub serves one fake JSON backend over a plain
 * object, so the real `PendingDeleteStore` can be tested without a medium.
 * @param {object} options - behavior overrides.
 * @param {Record<string, unknown>} [options.records] - records the unit loads.
 * @param {boolean} [options.openFails] - whether backend.get() throws.
 * @param {boolean} [options.putFails] - whether putRecord() throws.
 * @param {boolean} [options.deleteFails] - whether deleteRecord() throws.
 * @returns {{ ctx: any, calls: Array<unknown[]>, records: Record<string, unknown> }} fake Host context.
 */
function fakeStorage({ records = {}, openFails = false, putFails = false, deleteFails = false } = {}) {
  const calls = []
  const stored = { ...records }
  return {
    calls,
    records: stored,
    ctx: {
      logger: { info() {}, warn() {} },
      storage: {
        backend: {
          get(name) {
            if (name !== 'json') throw new Error(`no backend "${name}"`)
            if (openFails) throw new Error('storage backend "json" is not registered')
            return {
              kv: {
                open: async descriptor => {
                  calls.push(['open', descriptor.name, descriptor.version, descriptor.tables, descriptor.hasGlobal])
                  const table = descriptor.tables[0]
                  return {
                    loadAll: async () => ({ tables: { [table]: { ...stored } }, global: null }),
                    putRecord: async (putTable, key, value) => {
                      calls.push(['put', putTable, key, value])
                      if (putFails) throw new Error('disk full')
                      stored[key] = value
                    },
                    deleteRecord: async (deleteTable, key) => {
                      calls.push(['delete', deleteTable, key])
                      if (deleteFails) throw new Error('disk full')
                      delete stored[key]
                    },
                    close: async () => { calls.push(['close']) },
                  }
                },
              },
            }
          },
        },
      },
    },
  }
}

test('deletes a stored Session through the reservation and emits the removal event', async () => {
  const registryCalls = []
  const { ctx, emitted, state } = fakeContext({
    sessionId: ID,
    registry: {
      unpinSession: async id => { registryCalls.push(['unpin', id]) },
      unarchiveSession: async id => { registryCalls.push(['unarchive', id]) },
    },
  })
  const result = await deleteStoredSession(ctx, ID)
  assert.deepEqual(result, { sessionId: ID })
  assert.equal(state.deleted, true)
  assert.deepEqual(emitted, [['api-session/removed', ID]])
  assert.deepEqual(registryCalls, [['unpin', ID], ['unarchive', ID]])
})

test('clears the pending deletion mark when the delete succeeds', async () => {
  const { ctx } = fakeContext({ sessionId: ID })
  const store = fakeStore([ID])
  await deleteStoredSession(ctx, ID, store)
  assert.equal(store.isMarked(ID), false)
  assert.deepEqual(store.cleared, [ID])
})

test('refuses an id that is not a plain Session id', async () => {
  const { ctx } = fakeContext({ sessionId: ID })
  for (const bad of ['', '../etc', 'a/b', 'x'.repeat(201), null, 42]) {
    await assert.rejects(deleteStoredSession(ctx, bad), (error) => {
      assert.equal(error.code, 'bad-request')
      return true
    })
  }
})

test('refuses a backend without a delete capability', async () => {
  const { ctx, state } = fakeContext({ sessionId: ID, capabilities: { delete: false } })
  await assert.rejects(deleteStoredSession(ctx, ID), (error) => {
    assert.equal(error.code, 'unsupported-store')
    return true
  })
  assert.equal(state.deleted, false)
})

test('refuses a Session the store does not know', async () => {
  const { ctx, state } = fakeContext({ sessionId: ID, stored: false })
  await assert.rejects(deleteStoredSession(ctx, ID), (error) => {
    assert.equal(error.code, 'session-not-found')
    return true
  })
  assert.equal(state.deleted, false)
})

test('refuses while archive-admission activity is reported', async () => {
  const activity = [{ kind: 'turn' }, { kind: 'subagent', detail: 'child' }]
  const { ctx, state } = fakeContext({ sessionId: ID, activity })
  await assert.rejects(deleteStoredSession(ctx, ID), (error) => {
    assert.equal(error.code, 'session-busy')
    assert.deepEqual(error.activity, activity)
    return true
  })
  assert.equal(state.deleted, false)
})

test('refuses a live Session and never reserves it', async () => {
  const { ctx, state } = fakeContext({ sessionId: ID, live: true })
  await assert.rejects(deleteStoredSession(ctx, ID), (error) => {
    assert.equal(error.code, 'session-live')
    return true
  })
  assert.equal(state.deleted, false)
})

test('reports the mark state with a live refusal', async () => {
  const marked = fakeContext({ sessionId: ID, live: true })
  await assert.rejects(deleteStoredSession(marked.ctx, ID, fakeStore([ID])), (error) => {
    assert.equal(error.code, 'session-live')
    assert.equal(error.marked, true)
    return true
  })
  const plain = fakeContext({ sessionId: ID, live: true })
  await assert.rejects(deleteStoredSession(plain.ctx, ID, fakeStore([])), (error) => {
    assert.equal(error.code, 'session-live')
    assert.equal(error.marked, false)
    return true
  })
})

test('keeps the mark state false without a store', async () => {
  const { ctx } = fakeContext({ sessionId: ID, live: true })
  await assert.rejects(deleteStoredSession(ctx, ID), (error) => {
    assert.equal(error.code, 'session-live')
    assert.equal(error.marked, false)
    return true
  })
})

test('rethrows a reserveDeletion failure and releases nothing it never held', async () => {
  const reserveError = new Error('lease busy')
  const { ctx, state } = fakeContext({ sessionId: ID, reserveError })
  await assert.rejects(deleteStoredSession(ctx, ID), /lease busy/)
  assert.equal(state.deleted, false)
  assert.equal(state.released, 0)
})

test('maps a SessionAlreadyOwnedError from reserveDeletion to session-live', async () => {
  const owned = new Error(`session "${ID}" is already owned`)
  owned.name = 'SessionAlreadyOwnedError'
  const { ctx } = fakeContext({ sessionId: ID, reserveError: owned })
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

// --- pending-delete marks -------------------------------------------------

test('marks a stored Session for deletion at the next start', async () => {
  const { ctx } = fakeContext({ sessionId: ID })
  const store = fakeStore()
  const result = await markSessionForDeletion(ctx, ID, store)
  assert.equal(result.sessionId, ID)
  assert.equal(result.marked, true)
  assert.equal(typeof result.markedAt, 'number')
  assert.equal(result.already, undefined)
  assert.equal(store.isMarked(ID), true)
})

test('refuses to mark an id that is not a plain Session id', async () => {
  const { ctx } = fakeContext({ sessionId: ID })
  await assert.rejects(markSessionForDeletion(ctx, '../etc', fakeStore()), (error) => {
    assert.equal(error.code, 'bad-request')
    return true
  })
})

test('refuses to mark a Session the store does not know', async () => {
  const { ctx } = fakeContext({ sessionId: ID, stored: false })
  await assert.rejects(markSessionForDeletion(ctx, ID, fakeStore()), (error) => {
    assert.equal(error.code, 'session-not-found')
    return true
  })
})

test('refuses to mark when the backend cannot delete', async () => {
  const { ctx } = fakeContext({ sessionId: ID, capabilities: { delete: false } })
  await assert.rejects(markSessionForDeletion(ctx, ID, fakeStore()), (error) => {
    assert.equal(error.code, 'unsupported-store')
    return true
  })
})

test('marking an already marked Session is idempotent', async () => {
  const { ctx } = fakeContext({ sessionId: ID })
  const store = fakeStore([ID])
  const result = await markSessionForDeletion(ctx, ID, store)
  assert.equal(result.already, true)
  assert.equal(result.markedAt, 1000)
})

test('refuses to mark a Session whose delete is in flight', async () => {
  const { ctx } = fakeContext({ sessionId: ID })
  const first = deleteStoredSession(ctx, ID)
  await assert.rejects(markSessionForDeletion(ctx, ID, fakeStore()), (error) => {
    assert.equal(error.code, 'already-deleting')
    return true
  })
  await first
})

test('cancels a pending mark', async () => {
  const { ctx } = fakeContext({ sessionId: ID })
  const store = fakeStore([ID])
  const result = await unmarkSession(ctx, ID, store)
  assert.deepEqual(result, { sessionId: ID, marked: false })
  assert.equal(store.isMarked(ID), false)
})

test('cancelling an unmarked Session is idempotent', async () => {
  const { ctx } = fakeContext({ sessionId: ID })
  const result = await unmarkSession(ctx, ID, fakeStore())
  assert.deepEqual(result, { sessionId: ID, marked: false })
})

test('refuses to unmark an id that is not a plain Session id', async () => {
  const { ctx } = fakeContext({ sessionId: ID })
  await assert.rejects(unmarkSession(ctx, '', fakeStore()), (error) => {
    assert.equal(error.code, 'bad-request')
    return true
  })
})

test('lists every pending deletion mark with its mark time', async () => {
  const { ctx } = fakeContext({ sessionId: ID })
  const secondId = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const store = fakeStore([ID, secondId])
  const result = await listPendingMarks(ctx, store)
  assert.deepEqual(result.marks, [
    { sessionId: ID, markedAt: 1000 },
    { sessionId: secondId, markedAt: 1000 },
  ])
})

test('reports an empty mark list when nothing is marked', async () => {
  const { ctx } = fakeContext({ sessionId: ID })
  const result = await listPendingMarks(ctx, fakeStore())
  assert.deepEqual(result, { marks: [] })
})

// --- startup sweep ---------------------------------------------------------

test('the sweep deletes a marked Session the Host no longer holds', async () => {
  const { ctx, state, emitted } = fakeContext({ sessionId: ID })
  const store = fakeStore([ID])
  const report = await sweepPendingDeletions(ctx, store)
  assert.deepEqual(report.deleted, [ID])
  assert.deepEqual(report.kept, [])
  assert.deepEqual(report.dropped, [])
  assert.equal(state.deleted, true)
  assert.equal(store.isMarked(ID), false)
  assert.deepEqual(emitted, [['api-session/removed', ID]])
})

test('the sweep keeps the mark of a Session the Host still holds', async () => {
  const { ctx, state } = fakeContext({ sessionId: ID, live: true })
  const store = fakeStore([ID])
  const report = await sweepPendingDeletions(ctx, store)
  assert.deepEqual(report.kept, [ID])
  assert.deepEqual(report.deleted, [])
  assert.equal(state.deleted, false)
  assert.equal(store.isMarked(ID), true)
})

test('the sweep keeps the mark while work is still running', async () => {
  const { ctx, state } = fakeContext({ sessionId: ID, activity: [{ kind: 'job' }] })
  const store = fakeStore([ID])
  const report = await sweepPendingDeletions(ctx, store)
  assert.deepEqual(report.kept, [ID])
  assert.equal(state.deleted, false)
  assert.equal(store.isMarked(ID), true)
})

test('the sweep drops the mark of a Session that is already gone', async () => {
  const { ctx, state } = fakeContext({ sessionId: ID, stored: false })
  const store = fakeStore([ID])
  const report = await sweepPendingDeletions(ctx, store)
  assert.deepEqual(report.dropped, [ID])
  assert.deepEqual(report.deleted, [])
  assert.equal(state.deleted, false)
  assert.equal(store.isMarked(ID), false)
})

test('the sweep ignores ids whose delete is already in flight', async () => {
  const { ctx } = fakeContext({ sessionId: ID })
  const store = fakeStore([ID])
  const first = deleteStoredSession(ctx, ID, store)
  const report = await sweepPendingDeletions(ctx, store)
  // The sweep ran while the delete was in flight: it must not race a second sweep.
  assert.deepEqual(report.kept, [ID])
  assert.equal(store.isMarked(ID), true)
  await first
  assert.equal(store.isMarked(ID), false)
})

// --- durable store ---------------------------------------------------------

test('the store hydrates valid marks and skips malformed records', async () => {
  const { ctx } = fakeStorage({
    records: {
      [ID]: { version: 1, markedAt: 1234 },
      'not an id!': { version: 1, markedAt: 5 },
      'session-22222222-2222-3333-4444-555555555555': { version: 1 },
      'session-33333333-3333-4444-5555-666666666666': null,
    },
  })
  const store = new PendingDeleteStore()
  await store.open(ctx)
  assert.equal(store.isMarked(ID), true)
  assert.equal(store.markedAt(ID), 1234)
  assert.equal(store.isMarked('not an id!'), false)
  assert.equal(store.isMarked('session-22222222-2222-3333-4444-555555555555'), false)
  assert.equal(store.isMarked('session-33333333-3333-4444-5555-666666666666'), false)
  assert.deepEqual([...store.all()], [ID])
})

test('the store opens the declared unit shape', async () => {
  const { ctx, calls } = fakeStorage()
  const store = new PendingDeleteStore()
  await store.open(ctx)
  assert.deepEqual(calls, [['open', 'session_delete', 1, ['pending'], false]])
})

test('the store persists a mark before recording it', async () => {
  const { ctx, records } = fakeStorage()
  const store = new PendingDeleteStore()
  await store.mark(ctx, ID, 555)
  assert.equal(store.isMarked(ID), true)
  assert.deepEqual(records[ID], { version: 1, markedAt: 555 })
})

test('the store persists a cancellation before dropping the mark', async () => {
  const { ctx, records } = fakeStorage()
  const store = new PendingDeleteStore()
  await store.mark(ctx, ID, 555)
  await store.unmark(ctx, ID)
  assert.equal(store.isMarked(ID), false)
  assert.equal(ID in records, false)
})

test('marking fails loudly when the storage backend is unavailable', async () => {
  const { ctx } = fakeStorage({ openFails: true })
  const store = new PendingDeleteStore()
  await assert.rejects(store.mark(ctx, ID, 555), (error) => {
    assert.ok(error instanceof SessionDeleteError)
    assert.equal(error.code, 'store-unavailable')
    return true
  })
  assert.equal(store.isMarked(ID), false)
})

test('a failed write leaves the in-memory mark untouched', async () => {
  const { ctx } = fakeStorage({ putFails: true })
  const store = new PendingDeleteStore()
  await assert.rejects(store.mark(ctx, ID, 555), (error) => {
    assert.equal(error.code, 'store-unavailable')
    return true
  })
  assert.equal(store.isMarked(ID), false)
})

test('a failed cancellation keeps the mark so it cannot come back silently', async () => {
  const { ctx } = fakeStorage({ deleteFails: true })
  const store = new PendingDeleteStore()
  await store.mark(ctx, ID, 555)
  await assert.rejects(store.unmark(ctx, ID), (error) => {
    assert.equal(error.code, 'store-unavailable')
    return true
  })
  assert.equal(store.isMarked(ID), true)
})

test('the best-effort cancellation never throws', async () => {
  const { ctx } = fakeStorage({ deleteFails: true })
  const store = new PendingDeleteStore()
  await store.mark(ctx, ID, 555)
  await store.unmarkBestEffort(ctx, ID)
  assert.equal(store.isMarked(ID), true)
})

test('closing the store is idempotent', async () => {
  const { ctx, calls } = fakeStorage()
  const store = new PendingDeleteStore()
  await store.open(ctx)
  await store.close()
  await store.close()
  assert.deepEqual(calls.filter(call => call[0] === 'close'), [['close']])
})
