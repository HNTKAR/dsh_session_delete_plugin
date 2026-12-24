# @local/session-delete

Permanent Session deletion from the sidebar Session "..." menu, next to the shipped Archive action — with a durable "delete at the next Harness start" mark for Sessions the Host still holds.

DSH ships Archive only: archiving adds the Session id to the Workspace registry's archive set and leaves the stored log on disk. This bundle adds the missing permanent operation.

## Why some Sessions cannot be deleted immediately

A Host keeps the Agent of every Session it opened — and that Agent's log writer — for the whole Host lifetime. Opening a Session in a browser is enough: the Session Controller activates its Agent in the background, and DSH exposes no Agent unload or Session close API. Closing the Session's view (or every tab showing it) releases nothing on the Host, so `reserveDeletion` would refuse the Session (`SessionAlreadyOwnedError`) until the Host restarts.

The route therefore deletes only Sessions the Host no longer holds, through the persistence layer's official deletion contract: `sessionPersistence.reserveDeletion` claims the Session's write ownership and its `delete()` removes the stored directory and updates the backend's own bookkeeping. No file path is removed by hand and no on-disk layout is assumed.

## Delete at the next start

When the Host refuses a held Session, the confirmation dialog offers **Delete at next start** instead of a dead end:

- The mark is stored durably in the JSON KV backend (`session_delete` unit, `pending` table) and survives restarts; marking is idempotent and can be cancelled from the same dialog (**Cancel the mark**).
- Every marked Session's sidebar row wears a small trash glyph in its trailing cell (with the tooltip "Marked for deletion at the next start"), refreshed on page load and after every mark, cancel, or delete, so marked Sessions are visible at a glance.
- At every Harness start — before any Session can be resumed — a startup sweep deletes each marked Session the Host no longer holds, through the same reservation contract. A mark whose Session is already gone is dropped; one still held by a writer or running work survives to a later start.
- The deleted row leaves every open page without a reload (`api-session/removed`), exactly like an immediate delete.

## Use it

1. Hover a Session row in the left sidebar and press the **...** button.
2. Pick **Delete session** (danger tone and trash glyph, after **Archive**).
3. Check the Session named in the confirmation and press **Delete** or **Cancel**. **Cancel**, the close button, Escape, or a click on the mask dismisses it.
4. If the Host holds the Session, the dialog explains why and offers **Delete at next start**; the Session can be marked or unmarked from there.

The confirmation states what is deleted and what is kept, and warns that a held Session can only be deleted after a Harness restart. A refusal for running work names the families the Host still sees (a turn, a subagent, a background job, a scheduled task).

## What is deleted

- The Session's stored artifact, through the backend's own `reserveDeletion().delete()`: the persistence layer owns the stored directory (for JSONL, `session.v4.jsonl.zstd` and `session.lock` under the profile's `sessions/` root, every format generation included) and removes it atomically.
- The Session id is dropped from the Workspace registry's pin and archive sets, so it cannot reappear in either.
- The Session's pending deletion mark, when it carries one.

Left behind on purpose: projection-cache checkpoints under `storages/session_projcache/`, attachment records the Session referenced, workspace membership entries for the id (a missing Session is filtered from `sessionIds` on the next compose), and subagent Sessions the deleted Session created.

## Refusals

Immediate deletion is refused, with the reason shown in the dialog, when:

- an archive-admission provider still reports work for it: an open turn, a running subagent descendant, an owned background job, or an active scheduled task. Stop that work first;
- the Session is held by the Host: its Agent still holds the log's write handle and DSH exposes no Session unload or close API. The dialog then offers the next-start mark instead;
- the Session was reopened while the delete was being prepared, so the reservation refuses it;
- the Session does not exist any more;
- the profile stores Sessions with a backend whose `capabilities()` report no `delete` (the SQLite provider, for example). The route never guesses a file path for an unknown backend.

Marking is refused for the same backend and existence reasons, and for an id whose delete is already in flight. A refused delete or mark writes nothing. The routes are owner-only and accept no path from the caller: the Session id is validated against a plain id alphabet, and the backend owns every path.

## Files

| File | Role |
|---|---|
| `index.js` | Host: `POST /api/session-delete/delete`, `/mark`, `/unmark`, `/marks` routes, the durable `PendingDeleteStore` (JSON KV), the activity and liveness checks, `reserveDeletion().delete()`, the startup sweep, `api-session/removed` emission, and a read-only `sessionDelete.status()` Host face |
| `client.js` | Client: Session context-menu row, the `shell.overlay` confirmation dialog with the next-start mark and cancel controls, and the marked-Session trash badge in the sidebar row's trailing slot |
| `cordis.patch.yml` | Inserts the `session-delete` loader row |
| `locale/en.json`, `locale/ja.json` | Plugin Manager title and description |
| `icon.svg` | Plugin icon |
| `test/delete.test.mjs` | Host deletion-logic, mark, sweep, and durable-store tests over a faked persistence and storage contract (`node --test test/delete.test.mjs`) |
