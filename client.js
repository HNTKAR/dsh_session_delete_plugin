/**
 * Session delete — Client half.
 *
 * Adds one row to the sidebar Session row's "..." menu: **Delete session**, in
 * the danger tone, after the shipped Archive action. Picking it opens a
 * confirmation dialog that names the Session and states that its stored history
 * is removed permanently; confirming calls this bundle's Host route and closes
 * the dialog. The Host deletes the stored Session through the persistence
 * layer's official deletion contract.
 *
 * A Session this Host opened keeps its Agent — and the log's write handle — for
 * the whole Host lifetime, and DSH exposes no Agent unload or Session close
 * API, so the Host refuses such a Session (closing its view releases nothing on
 * the Host). The dialog turns that refusal into the supported path instead of a
 * dead end: the Session can be **marked for deletion at the next Harness start**
 * (one extra owner-only route each for marking and cancelling, both durable in
 * the Host's JSON KV store). The mark survives restarts; the Host's startup
 * sweep deletes the Session once it is no longer held, and the row then leaves
 * every open page through `api-session/removed`. A fourth owner-only route lists
 * the marks, and every marked Session's sidebar row wears the same trash glyph in
 * its trailing cell until the mark is gone. A refusal for work still running, or
 * a backend without a delete capability, stays in the dialog as localized text.
 *
 * Written for the browser module table: React and `react-dom` come from
 * `require(...)`, the dialog renders through a body portal (so it is above the
 * sidebar drawer, like the shipped dialogs), its stylesheet is one
 * Component-local element, and every color is a host `--dsw-alias-*` token, so
 * unmounting removes all of it. The dialog is one `shell.overlay` entry because
 * it must outlive the row menu that opened it.
 *
 * @module @local/session-delete/client
 */
window.__ModuleLoader__.load({
  id: '@local/session-delete',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement

    /** Locale namespace of the registered copy. */
    const NS = 'sessionDelete'
    /** Same exact route the Host half registers, relative to the page. */
    const DELETE_PATH = '/api/session-delete/delete'
    /** Same exact mark route the Host half registers, relative to the page. */
    const MARK_PATH = '/api/session-delete/mark'
    /** Same exact unmark route the Host half registers, relative to the page. */
    const UNMARK_PATH = '/api/session-delete/unmark'
    /** Same exact marks-list route the Host half registers, relative to the page. */
    const MARKS_PATH = '/api/session-delete/marks'
    /** The delete request is one unlink; a Host that never answers is reported instead of waiting forever. */
    const DELETE_TIMEOUT_MS = 30000

    /** Feature copy. */
    const DICTIONARY = {
      ja: {
        'menu.delete': 'セッションを削除',
        'confirm.title': 'このセッションを削除しますか？',
        'confirm.description': '「{title}」の保存済み会話ログをこの Harness の保存領域から削除します。アーカイブと違い、元に戻せません。',
        'confirm.note': 'Harness が保持しているセッションは、そのままでは削除できません。DSH にはエージェントを解放したりセッションを閉じたりする API がないため、Harness の再起動まで削除できず、その場合は「次回起動時に削除」にマークできます。',
        'confirm.keeps': '添付ファイルとキャッシュ、このセッションが作成したサブエージェントのセッションは残ります。',
        'confirm.untitled': '無題のセッション',
        'confirm.close': '閉じる',
        'confirm.cancel': 'キャンセル',
        'confirm.action': '削除',
        'confirm.pending': '削除しています…',
        'notice.deleted': 'セッションを削除しました',
        'notice.marked': 'マークしました。Harness の次回起動時に削除されます',
        'notice.unmarked': '「次回起動時に削除」マークを取り消しました',
        'badge.marked': '次回起動時に削除マーク済み',
        'mark.action': '次回起動時に削除',
        'mark.pending-action': 'マークしています…',
        'mark.pending': 'このセッションは「次回起動時に削除」マーク済みです。Harness の次回起動時、いかなるセッションより先にエージェント起動へ渡り、保持が解ければ削除されます。',
        'mark.cancel': 'マークを取り消す',
        'mark.cancel-pending': '取り消し中です…',
        'error.session-live': 'このセッションはこの Harness が保持しています。エージェントがログの書き込み権を保持し続け、DSH にはエージェントをアンロードする API がないため、Harness を再起動するまで削除できません。「次回起動時に削除」にマークしておけます。',
        'error.session-busy': 'このセッションでは作業がまだ実行中です。このダイアログをキャンセルし、作業を停止してから削除してください。',
        'error.session-not-found': 'このセッションの保存データが見つかりませんでした。すでに削除されている可能性があります。',
        'error.unsupported-store': 'このプロファイルのセッション保存形式には対応していません。JSONL 保存のセッションだけ削除できます。',
        'error.bad-request': 'セッション ID が正しくありません。',
        'error.already-deleting': 'このセッションは削除処理中です。',
        'error.store-unavailable': '削除マークを保存できませんでした。Harness の JSON ストレージが利用できません。',
        'error.timeout': '削除の応答がありませんでした。時間をおいて再読み込みし、セッションが消えているか確認してください。',
        'error.activity': '実行中: {list}',
        'activity.turn': 'ターン',
        'activity.subagent': 'サブエージェント',
        'activity.job': 'バックグラウンドジョブ',
        'activity.schedule': 'スケジュール',
        'activity.separator': '、',
        'error.failed': '削除できませんでした。',
      },
      en: {
        'menu.delete': 'Delete session',
        'confirm.title': 'Delete this session?',
        'confirm.description': 'Deletes the stored conversation log of “{title}” from this Harness’s session store. Unlike archiving, this cannot be undone.',
        'confirm.note': 'A session this Harness holds cannot be deleted as it is: DSH exposes no API to release its agent or close the session, so it can only be deleted after restarting the Harness — or marked for deletion at the next start.',
        'confirm.keeps': 'Attachments and caches are kept, and subagent sessions created by this session are not deleted.',
        'confirm.untitled': 'Untitled session',
        'confirm.close': 'Close',
        'confirm.cancel': 'Cancel',
        'confirm.action': 'Delete',
        'confirm.pending': 'Deleting…',
        'notice.deleted': 'Session deleted',
        'notice.marked': 'Marked — the session will be deleted at the next Harness start',
        'notice.unmarked': 'Deletion mark cancelled',
        'badge.marked': 'Marked for deletion at the next start',
        'mark.action': 'Delete at next start',
        'mark.pending-action': 'Marking…',
        'mark.pending': 'This session is marked for deletion at the next Harness start, before any session is resumed. It is deleted then if the Host no longer holds it.',
        'mark.cancel': 'Cancel the mark',
        'mark.cancel-pending': 'Cancelling…',
        'error.session-live': 'This Harness still holds this session: its agent keeps the log’s write handle and DSH exposes no agent unload API, so it cannot be deleted until the Harness restarts. You can mark it for deletion at the next start instead.',
        'error.session-busy': 'This session still has running work. Cancel this dialog, stop the work, then delete the session.',
        'error.session-not-found': 'The stored data for this session was not found. It may already be deleted.',
        'error.unsupported-store': 'This profile stores sessions in a form this plugin cannot delete; only JSONL stores are supported.',
        'error.bad-request': 'The session id is invalid.',
        'error.already-deleting': 'This session is already being deleted.',
        'error.store-unavailable': 'The deletion mark could not be stored: the Harness JSON storage is unavailable.',
        'error.timeout': 'The Host did not answer the delete request. Reload in a moment and check whether the session is gone.',
        'error.activity': 'Still running: {list}',
        'activity.turn': 'a turn',
        'activity.subagent': 'a subagent',
        'activity.job': 'a background job',
        'activity.schedule': 'a scheduled task',
        'activity.separator': ', ',
        'error.failed': 'The session could not be deleted.',
      },
    }

    /** Component-local stylesheet: one modal, host tokens only. */
    const CSS = `
.sdel-root {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  /* shell.overlay is click-through; an entry opts back in. */
  pointer-events: auto;
}
.sdel-mask {
  position: absolute;
  inset: 0;
  background: var(--dsw-alias-bg-mask-1);
  -webkit-backdrop-filter: var(--dsw-mask-blur);
  backdrop-filter: var(--dsw-mask-blur);
}
.sdel-card {
  position: relative;
  z-index: 1;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: min(400px, 100%);
  padding: 22px 24px 20px;
  border-radius: var(--dsw-radius-panel);
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--dsw-elevation-prominent);
  color: var(--dsw-alias-label-primary);
}
.sdel-card:focus { outline: none; }
.sdel-title {
  margin: 0;
  font-size: 16px;
  line-height: 24px;
  font-weight: 500;
}
.sdel-text {
  margin: 0;
  font-size: 14px;
  line-height: 22px;
  overflow-wrap: anywhere;
}
.sdel-note {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}
.sdel-error {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-state-error-primary);
  overflow-wrap: anywhere;
}
.sdel-status {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.sdel-mark {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sdel-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.sdel-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.sdel-close:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.sdel-close:disabled { cursor: not-allowed; opacity: 0.4; }
.sdel-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}
.sdel-button {
  box-sizing: border-box;
  height: 36px;
  padding: 0 14px;
  border: 0;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l3);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 14px;
  line-height: 22px;
  cursor: pointer;
}
.sdel-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.sdel-button:disabled { cursor: not-allowed; opacity: 0.4; }
.sdel-danger { color: var(--dsw-alias-state-error-primary); }
`

    /**
     * Trash glyph for the menu row; inherits the row's danger color.
     * @returns {any} the inline SVG.
     */
    function TrashIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        'aria-hidden': true,
        focusable: 'false',
        style: { display: 'block' },
      },
        h('g', {
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        },
          h('path', { d: 'M2.9 4.4h10.2' }),
          h('path', { d: 'M6.2 4.4V3.1h3.6v1.3' }),
          h('path', { d: 'M4.5 4.4l.5 8.1a1.4 1.4 0 0 0 1.4 1.3h3.2a1.4 1.4 0 0 0 1.4-1.3l.5-8.1' }),
          h('path', { d: 'M6.9 7v4.1' }),
          h('path', { d: 'M9.1 7v4.1' }),
        ),
      )
    }

    /**
     * Tiny observable pair (`getSnapshot`/`subscribe`) for the pending delete.
     * @param {any} initial - first value.
     * @returns {{ getSnapshot: () => any, subscribe: (listener: () => void) => () => void, set: (next: any) => void }} the store.
     */
    function createStore(initial) {
      let value = initial
      const listeners = new Set()
      return {
        getSnapshot: () => value,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        set(next) {
          if (next === value) return
          value = next
          for (const listener of [...listeners]) listener()
        },
      }
    }

    /**
     * Read one store through React state.
     * @param {{ getSnapshot: () => any, subscribe: (listener: () => void) => () => void }} store - the store.
     * @returns {any} the current value.
     */
    function useStore(store) {
      const [value, setValue] = React.useState(store.getSnapshot)
      React.useEffect(() => {
        setValue(store.getSnapshot())
        return store.subscribe(() => { setValue(store.getSnapshot()) })
      }, [store])
      return value
    }

    return {
      inject: ['locale', 'slots', 'contextMenus'],
      /**
       * Register the menu row, the confirmation overlay, and their copy.
       * @param {any} ctx - browser context.
       * @returns {void}
       */
      apply(ctx) {
        const pending = createStore(null)
        /** Element focus returns to after the dialog closes; captured once the menu has handed focus back. */
        let focusTarget = null
        /** Session row after (else before) the deleted one, focused after a successful delete. */
        let rowNeighbor = null

        ctx.effect(() => ctx.locale.register(NS, DICTIONARY), 'session-delete: copy')
        const t = ctx.locale.bind(NS)

        /**
         * The Session row beside the one whose trigger opened the menu, so a
         * successful delete can hand the keyboard to a surviving row. The row
         * contract is ui-workspace's `data-row-key`; absence simply skips it.
         * @param {Element | null} trigger - control that opened the row menu.
         * @returns {HTMLElement | null} an adjacent Session row.
         */
        const neighborRow = (trigger) => {
          const row = trigger instanceof Element ? trigger.closest('[data-row-key]') : null
          if (!(row instanceof HTMLElement)) return null
          const next = row.nextElementSibling
          if (next instanceof HTMLElement && next.hasAttribute('data-row-key')) return next
          const previous = row.previousElementSibling
          if (previous instanceof HTMLElement && previous.hasAttribute('data-row-key')) return previous
          return null
        }

        /**
         * Call the Host delete route.
         * @param {string} sessionId - Session to delete.
         * @returns {Promise<any>} the Host outcome.
         */
        const deleteSession = async (sessionId) => {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), DELETE_TIMEOUT_MS)
          try {
            const response = await fetch(DELETE_PATH, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId }),
              signal: controller.signal,
            })
            let payload = null
            try { payload = await response.json() } catch { payload = null }
            if (!response.ok || payload === null || payload.ok !== true) {
              const failure = new Error(typeof payload?.message === 'string' ? payload.message : 'delete failed')
              failure.code = typeof payload?.code === 'string' ? payload.code : 'failed'
              failure.activity = Array.isArray(payload?.activity) ? payload.activity : []
              failure.marked = payload?.marked === true
              throw failure
            }
            ctx.contextMenus.notify(t('notice.deleted'), true)
            void refreshMarks()
            return payload
          } catch (error) {
            if (controller.signal.aborted) {
              // Aborting only stops waiting; the Host may still finish. Report an
              // unknown outcome instead of inviting a blind retry.
              ctx.contextMenus.notify(t('error.timeout'), false)
              const failure = new Error('delete request timed out')
              failure.code = 'timeout'
              throw failure
            }
            throw error
          } finally {
            clearTimeout(timer)
          }
        }

        /**
         * Call the Host mark route: the Session is deleted at the next Harness start.
         * @param {string} sessionId - Session to mark.
         * @returns {Promise<any>} the Host outcome.
         */
        const markSession = async (sessionId) => {
          const response = await fetch(MARK_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId }),
          })
          let payload = null
          try { payload = await response.json() } catch { payload = null }
          if (!response.ok || payload === null || payload.ok !== true) {
            const failure = new Error(typeof payload?.message === 'string' ? payload.message : 'mark failed')
            failure.code = typeof payload?.code === 'string' ? payload.code : 'failed'
            throw failure
          }
          ctx.contextMenus.notify(t('notice.marked'), true)
          return payload
        }

        /**
         * Call the Host unmark route: the pending deletion mark is cancelled.
         * @param {string} sessionId - Session whose mark to cancel.
         * @returns {Promise<any>} the Host outcome.
         */
        const unmarkSession = async (sessionId) => {
          const response = await fetch(UNMARK_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId }),
          })
          let payload = null
          try { payload = await response.json() } catch { payload = null }
          if (!response.ok || payload === null || payload.ok !== true) {
            const failure = new Error(typeof payload?.message === 'string' ? payload.message : 'unmark failed')
            failure.code = typeof payload?.code === 'string' ? payload.code : 'failed'
            throw failure
          }
          ctx.contextMenus.notify(t('notice.unmarked'), true)
          return payload
        }

        /** Session ids the Host currently holds deletion marks for; the row badges read it. */
        const markedStore = createStore(new Set())

        /**
         * Pull the current deletion marks and refresh the badge store. Best-effort:
         * a page keeps its last known marks when the Host does not answer, because
         * the badge is an indicator, not a control.
         * @returns {Promise<void>} always resolves.
         */
        const refreshMarks = async () => {
          try {
            const response = await fetch(MARKS_PATH, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({}),
            })
            if (!response.ok) return
            const payload = await response.json()
            if (payload === null || payload.ok !== true || !Array.isArray(payload.marks)) return
            const ids = payload.marks
              .map(mark => mark !== null && typeof mark === 'object' ? mark.sessionId : null)
              .filter(id => typeof id === 'string')
            markedStore.set(new Set(ids))
          } catch {
            // Keep the last known marks; the next refresh corrects the badge.
          }
        }

        /**
         * Sidebar row badge: the trash glyph of a Session marked for deletion at
         * the next Harness start. Non-interactive like every trailing-slot
         * occupant, addressed purely by the Session id the row hands over — it
         * never binds or retains the Session.
         * @param {{ sessionId: string }} props - the row's Session identity.
         * @returns {any} the badge or null.
         */
        function MarkedBadge({ sessionId }) {
          const marked = useStore(markedStore)
          if (!marked.has(sessionId)) return null
          return h('span', {
            role: 'img',
            title: t('badge.marked'),
            'aria-label': t('badge.marked'),
            style: { display: 'inline-flex', alignItems: 'center', color: 'var(--dsw-alias-state-error-primary)' },
          }, h(TrashIcon))
        }

        /**
         * Open the confirmation for one row.
         * @param {{ sessionId: string, displayTitle: string }} target - the clicked Session.
         * @returns {void}
         */
        const requestDelete = (target) => {
          pending.set({ sessionId: target.sessionId, displayTitle: target.displayTitle ?? '' })
        }

        /**
         * Close the confirmation. After a successful delete the row is about to
         * disappear, so hand focus to its neighbor instead of a doomed trigger.
         * @param {boolean} [deleted] - whether the Session was deleted.
         * @returns {void}
         */
        const settleDelete = (deleted = false) => {
          pending.set(null)
          const focus = focusTarget
          const neighbor = rowNeighbor
          focusTarget = null
          rowNeighbor = null
          if (deleted && neighbor !== null && neighbor.isConnected) {
            neighbor.focus()
            return
          }
          if (focus !== null && focus.isConnected) focus.focus()
        }

        /**
         * Localize one Host failure code, falling back to the Host's own text;
         * a still-running refusal names the activity families the Host reported.
         * @param {Error & { code?: string, activity?: readonly unknown[] }} error - rejected delete call.
         * @param {(key: string, params?: Record<string, unknown>) => string} translate - namespace translator.
         * @returns {string} localized message.
         */
        const messageOf = (error, translate) => {
          const key = `error.${error?.code ?? 'failed'}`
          const localized = translate(key)
          const base = localized !== key ? localized : (error?.message || translate('error.failed'))
          if (error?.code !== 'session-busy' || !Array.isArray(error.activity) || error.activity.length === 0) {
            return base
          }
          const families = []
          for (const item of error.activity) {
            const kind = typeof item === 'string' ? item
              : item !== null && typeof item === 'object' && typeof item.kind === 'string' ? item.kind : null
            if (kind !== null && !families.includes(kind)) families.push(kind)
          }
          if (families.length === 0) return base
          const names = families.map((kind) => {
            const familyKey = `activity.${kind}`
            const family = translate(familyKey)
            return family === familyKey ? kind : family
          }).join(translate('activity.separator'))
          return `${base} ${translate('error.activity', { list: names })}`
        }

        /**
         * One open confirmation. State resets with the pending request's key.
         * @param {{ request: { sessionId: string, displayTitle: string }, t: (key: string, params?: Record<string, unknown>) => string }} props - pending request and translator.
         * @returns {any} the dialog.
         */
        function DeleteForm({ request, t: translate }) {
          const [busy, setBusy] = React.useState(false)
          const [markBusy, setMarkBusy] = React.useState(false)
          const [error, setError] = React.useState('')
          /** 'none' without a live refusal; 'offered' after one (not yet marked); 'marked' once marked. */
          const [markPhase, setMarkPhase] = React.useState('none')
          const cancelRef = React.useRef(null)
          const cardRef = React.useRef(null)
          React.useEffect(() => {
            // By mount the context menu has handed focus back to its trigger, so
            // that is the control (and row) to come back to when this dialog closes.
            const active = document.activeElement
            focusTarget = active instanceof HTMLElement ? active : null
            rowNeighbor = neighborRow(focusTarget)
            if (cancelRef.current !== null) cancelRef.current.focus()
          }, [])
          React.useEffect(() => {
            // A disabled focused button drops focus to the body; hold it on the card.
            if ((busy || markBusy) && cardRef.current !== null) cardRef.current.focus()
          }, [busy, markBusy])
          React.useEffect(() => {
            /**
             * Keep Escape and Tab inside the dialog unless work is in flight.
             * @param {KeyboardEvent} event - document key event.
             * @returns {void}
             */
            const onKeyDown = (event) => {
              if (event.defaultPrevented) return
              if (event.key === 'Escape') {
                if (busy || markBusy) return
                event.preventDefault()
                settleDelete()
                return
              }
              if (event.key !== 'Tab') return
              const card = cardRef.current
              if (card === null) return
              const items = [...card.querySelectorAll('button:not(:disabled)')]
              if (items.length === 0) {
                event.preventDefault()
                card.focus()
                return
              }
              const first = items[0]
              const last = items[items.length - 1]
              const active = document.activeElement
              if (!card.contains(active)) {
                event.preventDefault()
                ;(event.shiftKey ? last : first).focus()
                return
              }
              if (event.shiftKey && active === first) {
                event.preventDefault()
                last.focus()
              } else if (!event.shiftKey && active === last) {
                event.preventDefault()
                first.focus()
              }
            }
            document.addEventListener('keydown', onKeyDown)
            return () => { document.removeEventListener('keydown', onKeyDown) }
          }, [busy, markBusy])
          const confirm = () => {
            if (busy || markBusy) return
            setBusy(true)
            setError('')
            setMarkPhase('none')
            deleteSession(request.sessionId).then(() => {
              settleDelete(true)
            }).catch((reason) => {
              // A timeout reports an unknown outcome through its notice and closes;
              // every other refusal stays in the dialog. A held Session offers the
              // next-start mark instead of a dead end.
              if (reason?.code === 'timeout') {
                settleDelete()
                return
              }
              setBusy(false)
              setError(messageOf(reason, translate))
              setMarkPhase(reason?.code === 'session-live' ? (reason?.marked === true ? 'marked' : 'offered') : 'none')
            })
          }
          /** Mark the held Session for deletion at the next Harness start. */
          const applyMark = () => {
            if (busy || markBusy) return
            setMarkBusy(true)
            markSession(request.sessionId).then(() => {
              setMarkBusy(false)
              setMarkPhase('marked')
              setError('')
              void refreshMarks()
            }).catch((reason) => {
              setMarkBusy(false)
              setError(messageOf(reason, translate))
            })
          }
          /** Cancel the pending mark; the session stays held, so the offer returns. */
          const cancelMark = () => {
            if (busy || markBusy) return
            setMarkBusy(true)
            unmarkSession(request.sessionId).then(() => {
              setMarkBusy(false)
              setMarkPhase('offered')
              setError(translate('error.session-live'))
              void refreshMarks()
            }).catch((reason) => {
              setMarkBusy(false)
              setError(messageOf(reason, translate))
            })
          }
          return createPortal(h('div', { className: 'sdel-root' },
            h('style', null, CSS),
            h('div', { className: 'sdel-mask', 'aria-hidden': true, onClick: () => { if (!busy && !markBusy) settleDelete() } }),
            h('div', {
              ref: cardRef,
              className: 'sdel-card',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-busy': busy || markBusy,
              'aria-labelledby': 'session-delete-title',
              tabIndex: -1,
            },
              h('div', { className: 'sdel-header' },
                h('h2', { id: 'session-delete-title', className: 'sdel-title' }, translate('confirm.title')),
                h('button', {
                  type: 'button',
                  className: 'sdel-close',
                  'aria-label': translate('confirm.close'),
                  disabled: busy || markBusy,
                  onClick: () => { if (!busy && !markBusy) settleDelete() },
                },
                  h('svg', {
                    viewBox: '0 0 16 16',
                    width: 14,
                    height: 14,
                    'aria-hidden': true,
                    focusable: 'false',
                  },
                    h('path', {
                      d: 'M4 4l8 8M12 4l-8 8',
                      fill: 'none',
                      stroke: 'currentColor',
                      strokeWidth: 1.4,
                      strokeLinecap: 'round',
                    }),
                  ),
                ),
              ),
              h('p', { className: 'sdel-text' }, translate('confirm.description', {
                title: request.displayTitle || translate('confirm.untitled'),
              })),
              h('p', { className: 'sdel-note' }, translate('confirm.note')),
              h('p', { className: 'sdel-note' }, translate('confirm.keeps')),
              error === '' ? null : h('p', { className: 'sdel-error', role: 'alert' }, error),
              busy ? h('p', { className: 'sdel-status', role: 'status' }, translate('confirm.pending')) : null,
              markPhase === 'offered'
                ? h('div', { className: 'sdel-mark' },
                    h('button', {
                      type: 'button',
                      className: 'sdel-button',
                      disabled: busy || markBusy,
                      onClick: applyMark,
                    }, markBusy ? translate('mark.pending-action') : translate('mark.action')),
                  )
                : null,
              markPhase === 'marked'
                ? h('div', { className: 'sdel-mark' },
                    h('p', { className: 'sdel-note' }, translate('mark.pending')),
                    h('button', {
                      type: 'button',
                      className: 'sdel-button',
                      disabled: busy || markBusy,
                      onClick: cancelMark,
                    }, markBusy ? translate('mark.cancel-pending') : translate('mark.cancel')),
                  )
                : null,
              h('div', { className: 'sdel-actions' },
                h('button', {
                  ref: cancelRef,
                  type: 'button',
                  className: 'sdel-button',
                  disabled: busy || markBusy,
                  onClick: () => { if (!busy && !markBusy) settleDelete() },
                }, translate('confirm.cancel')),
                h('button', {
                  type: 'button',
                  className: 'sdel-button sdel-danger',
                  disabled: busy || markBusy,
                  onClick: confirm,
                }, translate('confirm.action')),
              ),
            ),
          ), document.body)
        }

        /**
         * The overlay entry: nothing while no confirmation is pending.
         * @param {{ t: (key: string, params?: Record<string, unknown>) => string }} props - locale seat.
         * @returns {any} the dialog or null.
         */
        function DeleteDialog(props) {
          const request = useStore(pending)
          if (request === null) return null
          return h(DeleteForm, { key: request.sessionId, request, t: props.t })
        }

        ctx.effect(() => ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
          name: 'contextMenu.icon',
          key: 'session-delete.trash',
        }, TrashIcon)), 'session-delete: menu icon')

        ctx.effect(() => ctx.contextMenus.register({
          id: 'session-delete.session',
          target: 'session',
          order: 650,
          observe: () => [ctx.locale],
          resolve: target => [{
            id: 'deleteSession',
            label: t('menu.delete'),
            icon: { key: 'session-delete.trash' },
            danger: true,
            afterContent: true,
            separatorBefore: true,
            run: () => { requestDelete(target) },
          }],
        }), 'session-delete: session menu row')

        ctx.effect(() => ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({
          name: 'sidebar.session.row.trailing',
          id: 'session-delete-marked',
          order: 100,
        }, MarkedBadge)), 'session-delete: marked-session badge')

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'session-delete-confirm',
          locale: NS,
        }, DeleteDialog))

        void refreshMarks()
      },
    }
  },
})
