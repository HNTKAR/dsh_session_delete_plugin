# @local/session-delete

Permanent Session deletion from the sidebar Session "..." menu, next to the shipped Archive action.

DSH ships Archive only: archiving adds the Session id to the Workspace registry's archive set and leaves the stored log on disk. This bundle adds the missing permanent operation.

A Host keeps the Agent of every Session it opened — and that Agent's log writer — for the whole Host lifetime. The route therefore deletes only closed Sessions, through the persistence layer's official deletion contract: `sessionPersistence.reserveDeletion` claims the Session's write ownership and its `delete()` removes the stored directory and updates the backend's own bookkeeping. No file path is removed by hand and no on-disk layout is assumed. DSH exposes no Agent unload API, so a Session that is still open is refused instead: close it (or restart the Host) first.

## Use it

1. Hover a Session row in the left sidebar and press the **...** button.
2. Pick **Delete session** (danger tone and trash glyph, after **Archive**).
3. Check the Session named in the confirmation and press **Delete** or **Cancel**. **Cancel**, the close button, Escape, or a click on the mask dismisses it.

The row disappears from every open page without a reload. Nothing is sent off this machine.

The confirmation states what is deleted and what is kept, and warns that an open Session cannot be deleted — close it first. A refusal for running work names the families the Host still sees (a turn, a subagent, a background job, a scheduled task).

## What is deleted

- The Session's stored artifact, through the backend's own `reserveDeletion().delete()`: the persistence layer owns the stored directory (for JSONL, `session.v4.jsonl.zstd` and `session.lock` under the profile's `sessions/` root, every format generation included) and removes it atomically.
- The Session id is dropped from the Workspace registry's pin and archive sets, so it cannot reappear in either.

Left behind on purpose: projection-cache checkpoints under `storages/session_projcache/`, attachment records the Session referenced, workspace membership entries for the id (a missing Session is filtered from `sessionIds` on the next compose), and subagent Sessions the deleted Session created.

## Refusals

Deletion is refused, with the reason shown in the dialog, when:

- an archive-admission provider still reports work for it: an open turn, a running subagent descendant, an owned background job, or an active scheduled task. Stop that work first;
- the Session is still open: its Agent still holds the log's write handle and this Host exposes no Session unload API. Close the Session (or restart the Harness), then delete;
- the Session was reopened while the delete was being prepared, so the reservation refuses it;
- the Session does not exist any more;
- the profile stores Sessions with a backend whose `capabilities()` report no `delete` (the SQLite provider, for example). The route never guesses a file path for an unknown backend.

A refusal writes nothing. The route is owner-only and accepts no path from the caller: the Session id is validated against a plain id alphabet, and the backend owns every path.

## Files

| File | Role |
|---|---|
| `index.js` | Host: `POST /api/session-delete/delete`, activity and liveness checks, `reserveDeletion().delete()`, `api-session/removed` emission, and a read-only `sessionDelete.status()` Host face |
| `client.js` | Client: Session context-menu row and the `shell.overlay` confirmation dialog |
| `cordis.patch.yml` | Inserts the `session-delete` loader row |
| `locale/en.json`, `locale/ja.json` | Plugin Manager title and description |
| `icon.svg` | Plugin icon |
| `test/delete.test.mjs` | Host deletion-logic tests over a faked persistence contract (`node --test test/delete.test.mjs`) |
