# @local/session-delete

Permanent Session deletion from the sidebar Session "..." menu, next to the shipped Archive action.

DSH ships Archive only: archiving adds the Session id to the Workspace registry's archive set and leaves the stored log on disk. This bundle adds the missing permanent operation.

A Host keeps the Agent of every Session it opened — and that Agent's log writer — for the whole Host lifetime, so unlinking the log under it would only let a later append recreate a partial Session. The route therefore unloads the exact Agent first (`sessionController.unloadSession`): the write handle closes, the Session leaves the store, and the durable log stays untouched. That is why a Session you are currently viewing can be deleted: the open view is unloaded rather than left writing into a removed file.

## Use it

1. Hover a Session row in the left sidebar and press the **...** button.
2. Pick **Delete session** (danger tone and trash glyph, after **Archive**).
3. Check the Session named in the confirmation and press **Delete** or **Cancel**. **Cancel**, the close button, Escape, or a click on the mask dismisses it.

The row disappears from every open page without a reload. Nothing is sent off this machine.

The confirmation states what is deleted and what is kept, and warns that deleting stops the Session's live Agent (and closes a view that had it open). A refusal for running work names the families the Host still sees (a turn, a subagent, a background job, a scheduled task).

## What is deleted

- The Session's JSONL Session directory: `session.v4.jsonl.zstd` (or its current format generation) and `session.lock`, under the profile's `sessions/` root. Every format generation in that directory goes with it.
- The Session id is dropped from the Workspace registry's pin and archive sets, so it cannot reappear in either.
- The live Agent, if the Session had one: it is unloaded before the unlink, so its log writer is closed and the Session leaves the Host's store.

Left behind on purpose: projection-cache checkpoints under `storages/session_projcache/`, attachment records the Session referenced, workspace membership entries for the id (a missing Session is filtered from `sessionIds` on the next compose), and subagent Sessions the deleted Session created.

## Refusals

Deletion is refused, with the reason shown in the dialog, when:

- an archive-admission provider still reports work for it: an open turn, a running subagent descendant, an owned background job, or an active scheduled task. Stop that work first;
- the unload is refused because a turn started while the delete was prepared;
- the Session's live Agent belongs to another owner (subagent routing), so this Host cannot unload it;
- the Host exposes no Session unload capability. Restarting the Harness releases every resident Agent, and the delete then succeeds;
- the Session was reopened while the delete was being prepared;
- the Session does not exist any more;
- the profile stores Sessions with a backend other than JSONL (the SQLite provider, for example). The route never guesses a file path for an unknown backend.

A refusal writes nothing. The route is owner-only and accepts no path from the caller: the Session id is validated against a plain id alphabet and the path always comes from `sessionPersistence.stat()`.

## Files

| File | Role |
|---|---|
| `index.js` | Host: `POST /api/session-delete/delete`, Agent unload, activity checks, JSONL directory removal, `api-session/removed` emission, and a read-only `sessionDelete.status()` Host face |
| `client.js` | Client: Session context-menu row and the `shell.overlay` confirmation dialog |
| `cordis.patch.yml` | Inserts the `session-delete` loader row |
| `locale/en.json`, `locale/ja.json` | Plugin Manager title and description |
| `icon.svg` | Plugin icon |
| `test/delete.test.mjs` | Host deletion-logic tests over temporary directories (`node --test test/delete.test.mjs`) |
