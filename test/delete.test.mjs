/**
 * Host-side deletion-logic tests for the session-delete bundle.
 *
 * These run without a Harness: each test builds a temporary Session store
 * layout and a small context that answers the Service and Event points
 * `deleteStoredSession` reads. `node --test test/delete.test.mjs`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deleteStoredSession, removalTarget, SessionDeleteError } from '../index.js'

/**
 * Build a session directory with one artifact and one lock file.
 * @param {string} sessionId - directory and Session id.
 * @returns {Promise<{ root: string, directory: string, artifact: string }>} the layout.
 */
async function sessionLayout(sessionId) {
  const root = await mkdtemp(join(tmpdir(), 'session-delete-test-'))
  const directory = join(root, sessionId)
  const artifact = join(directory, 'session.v4.jsonl.zstd')
  await mkdir(directory, { recursive: true })
  await writeFile(artifact, 'stored session')
  await writeFile(join(directory, 'session.lock'), 'lock')
  return { root, directory, artifact }
}

/**
 * Build a context the deletion path accepts.
 * @param {object} options - behavior overrides.
 * @param {string} options.sessionId - Session the store knows.
 * @param {string | undefined} options.artifactPath - stored location.
 * @param {string} [options.kind] - location kind.
 * @param {boolean} [options.stored] - whether the store has a snapshot for the id.
 * @param {boolean} [options.live] - whether the Session store or Agent registry holds it.
 * @param {string | (() => string | Promise<string>) | undefined} [options.unload] - `sessionController.unloadSession` outcome, a function producing one, or undefined for a Host without the capability.
 * @param {boolean} [options.reopened] - whether a page reopens the Session while the unload runs.
 * @param {readonly object[]} [options.activity] - archive-admission activity.
 * @param {object} [options.registry] - Workspace registry face.
 * @returns {{ ctx: any, emitted: Array<[string, string]>, calls: Array<[string, string]> }} fake Host context.
 */
function fakeContext({
  sessionId, artifactPath, kind = 'jsonl', stored = true, live = false,
  unload, reopened = false, activity = [], registry,
}) {
  const emitted = []
  const calls = []
  let resident = live
  return {
    ctx: {
      sessionPersistence: {
        stat: async id => id !== sessionId || !stored ? undefined : {
          header: { id },
          revision: 'revision',
          ...(artifactPath === undefined ? {} : { location: { kind, path: artifactPath } }),
        },
      },
      get(name) {
        if (name === 'sessions') return { get: id => resident && id === sessionId ? {} : undefined }
        if (name === 'agents') return { get: () => undefined }
        if (name === 'workspaceRegistry') return registry
        if (name === 'sessionController') {
          if (unload === undefined) return undefined
          return {
            unloadSession: async (id) => {
              calls.push(['unload', id])
              const outcome = typeof unload === 'function' ? await unload() : unload
              if (outcome === 'unloaded' || outcome === 'not-live') resident = reopened
              return outcome
            },
          }
        }
        return undefined
      },
      waterfall: async () => activity,
      emit: (type, id) => { emitted.push([type, id]) },
      logger: { info() {}, warn() {} },
    },
    emitted,
    calls,
  }
}

test('removes the whole Session directory and emits the removal event', async () => {
  const id = 'session-11111111-2222-3333-4444-555555555555'
  const { root, directory, artifact } = await sessionLayout(id)
  try {
    const registryCalls = []
    const { ctx, emitted } = fakeContext({
      sessionId: id,
      artifactPath: artifact,
      registry: {
        unpinSession: async sessionId => { registryCalls.push(['unpin', sessionId]) },
        unarchiveSession: async sessionId => { registryCalls.push(['unarchive', sessionId]) },
      },
    })
    const result = await deleteStoredSession(ctx, id)
    assert.deepEqual(result, { sessionId: id, path: directory, directory: true })
    assert.equal(existsSync(directory), false)
    assert.deepEqual(registryCalls, [['unpin', id], ['unarchive', id]])
    assert.deepEqual(emitted, [['api-session/removed', id]])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('unloads the live Agent before removing the Session directory', async () => {
  const id = 'session-unload'
  const { root, directory, artifact } = await sessionLayout(id)
  try {
    const { ctx, emitted, calls } = fakeContext({
      sessionId: id,
      artifactPath: artifact,
      live: true,
      unload: async () => {
        // The durable log is still intact when the Host is asked to unload.
        assert.equal(await readFile(artifact, 'utf8'), 'stored session')
        return 'unloaded'
      },
    })
    const result = await deleteStoredSession(ctx, id)
    assert.deepEqual(result, { sessionId: id, path: directory, directory: true })
    assert.deepEqual(calls, [['unload', id]])
    assert.equal(existsSync(directory), false)
    assert.deepEqual(emitted, [['api-session/removed', id]])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('refuses a Session whose turn started before the unload and keeps its log', async () => {
  const id = 'session-busy-unload'
  const { root, artifact } = await sessionLayout(id)
  try {
    const { ctx } = fakeContext({ sessionId: id, artifactPath: artifact, live: true, unload: 'running' })
    await assert.rejects(deleteStoredSession(ctx, id), (error) => {
      assert.equal(error instanceof SessionDeleteError, true)
      assert.equal(error.code, 'session-busy')
      return true
    })
    assert.equal(await readFile(artifact, 'utf8'), 'stored session')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('refuses a Session another owner holds and keeps its log', async () => {
  const id = 'session-owned'
  const { root, artifact } = await sessionLayout(id)
  try {
    const { ctx } = fakeContext({ sessionId: id, artifactPath: artifact, live: true, unload: 'not-owned' })
    await assert.rejects(deleteStoredSession(ctx, id), (error) => {
      assert.equal(error.code, 'session-live')
      return true
    })
    assert.equal(await readFile(artifact, 'utf8'), 'stored session')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('refuses a live Session on a Host without the unload capability', async () => {
  const id = 'session-no-capability'
  const { root, artifact } = await sessionLayout(id)
  try {
    const { ctx } = fakeContext({ sessionId: id, artifactPath: artifact, live: true })
    await assert.rejects(deleteStoredSession(ctx, id), (error) => {
      assert.equal(error.code, 'session-live')
      assert.match(error.message, /no Session unload capability/)
      return true
    })
    assert.equal(await readFile(artifact, 'utf8'), 'stored session')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('refuses a Session reopened while the unload ran and keeps its log', async () => {
  const id = 'session-reopened'
  const { root, artifact } = await sessionLayout(id)
  try {
    const { ctx } = fakeContext({
      sessionId: id,
      artifactPath: artifact,
      live: true,
      unload: 'unloaded',
      reopened: true,
    })
    await assert.rejects(deleteStoredSession(ctx, id), (error) => {
      assert.equal(error.code, 'session-live')
      assert.match(error.message, /reopened/)
      return true
    })
    assert.equal(await readFile(artifact, 'utf8'), 'stored session')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('refuses a Session whose work is still running', async () => {
  const id = 'session-busy'
  const { root, artifact } = await sessionLayout(id)
  try {
    const { ctx } = fakeContext({ sessionId: id, artifactPath: artifact, activity: [{ kind: 'turn' }, { kind: 'schedule' }, { kind: 'turn' }] })
    await assert.rejects(deleteStoredSession(ctx, id), (error) => {
      assert.match(error.message, /running work \(turn, schedule\)/)
      assert.deepEqual(error.activity, ['turn', 'schedule'])
      return true
    })
    assert.equal(existsSync(artifact), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('refuses an id that is not a plain Session id and never touches the filesystem', async () => {
  const { ctx } = fakeContext({ sessionId: 'x', artifactPath: undefined })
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

test('refuses a backend other than JSONL', async () => {
  const { ctx } = fakeContext({ sessionId: 'session-db', artifactPath: '/tmp/sessions.sqlite', kind: 'sqlite' })
  await assert.rejects(deleteStoredSession(ctx, 'session-db'), (error) => {
    assert.equal(error.code, 'unsupported-store')
    return true
  })
})

test('removes only the artifact when its directory is not named after the Session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-delete-test-'))
  const directory = join(root, 'project')
  const artifact = join(directory, 'session.v4.jsonl.zstd')
  await mkdir(directory, { recursive: true })
  await writeFile(artifact, 'stored session')
  await writeFile(join(directory, 'session.lock'), 'lock')
  await writeFile(join(directory, 'keep.txt'), 'keep')
  try {
    assert.deepEqual(removalTarget(artifact, 'session-other'), { path: artifact, directory: false })
    const { ctx } = fakeContext({ sessionId: 'session-other', artifactPath: artifact })
    const result = await deleteStoredSession(ctx, 'session-other')
    assert.deepEqual(result, { sessionId: 'session-other', path: artifact, directory: false })
    assert.equal(existsSync(artifact), false)
    assert.equal(await readFile(join(directory, 'keep.txt'), 'utf8'), 'keep')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('rejects a relative or empty artifact path instead of guessing', () => {
  assert.throws(() => removalTarget('relative/session.v4.jsonl.zstd', 'session-x'), (error) => {
    assert.equal(error.code, 'unsupported-store')
    return true
  })
  assert.throws(() => removalTarget('', 'session-x'), /no absolute artifact path/)
})
