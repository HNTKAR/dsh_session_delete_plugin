/**
 * Session delete — Client half.
 *
 * Adds one row to the sidebar Session row's "..." menu: **Delete session**, in
 * the danger tone, after the shipped Archive action. Picking it opens a
 * confirmation dialog that names the Session and states that its stored history
 * is removed permanently; confirming calls this bundle's Host route and closes
 * the dialog. The Host deletes the stored Session through the persistence
 * layer's official deletion contract; a Session that is still open cannot be
 * deleted (DSH exposes no Agent unload), and a refusal (work still running, an
 * open Session, or a backend without a delete capability) stays in the dialog
 * as localized text.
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
    /** The delete request is one unlink; a Host that never answers is reported instead of waiting forever. */
    const DELETE_TIMEOUT_MS = 30000

    /** Feature copy. */
    const DICTIONARY = {
      ja: {
        'menu.delete': 'セッションを削除',
        'confirm.title': 'このセッションを削除しますか？',
        'confirm.description': '「{title}」の保存済み会話ログをこの Harness の保存領域から削除します。アーカイブと違い、元に戻せません。',
        'confirm.note': '開いたままのセッションは削除できません。ほかのタブやパネルで開いている場合は、削除する前にそのセッションを閉じてください。',
        'confirm.keeps': '添付ファイルとキャッシュ、このセッションが作成したサブエージェントのセッションは残ります。',
        'confirm.untitled': '無題のセッション',
        'confirm.close': '閉じる',
        'confirm.cancel': 'キャンセル',
        'confirm.action': '削除',
        'confirm.pending': '削除しています…',
        'notice.deleted': 'セッションを削除しました',
        'error.session-live': 'このセッションはまだ開いたままで、エージェントがログを保持しているため削除できませんでした。セッションを閉じて（または Harness を再起動して）から、もう一度お試しください。',
        'error.session-busy': 'このセッションでは作業がまだ実行中です。このダイアログをキャンセルし、作業を停止してから削除してください。',
        'error.session-not-found': 'このセッションの保存データが見つかりませんでした。すでに削除されている可能性があります。',
        'error.unsupported-store': 'このプロファイルのセッション保存形式には対応していません。JSONL 保存のセッションだけ削除できます。',
        'error.bad-request': 'セッション ID が正しくありません。',
        'error.already-deleting': 'このセッションは削除処理中です。',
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
        'confirm.note': 'Open sessions cannot be deleted. If another tab or panel has this session open, close it before deleting.',
        'confirm.keeps': 'Attachments and caches are kept, and subagent sessions created by this session are not deleted.',
        'confirm.untitled': 'Untitled session',
        'confirm.close': 'Close',
        'confirm.cancel': 'Cancel',
        'confirm.action': 'Delete',
        'confirm.pending': 'Deleting…',
        'notice.deleted': 'Session deleted',
        'error.session-live': 'This session is still open and its agent holds the log, so it could not be deleted. Close it (or restart the Host), then try again.',
        'error.session-busy': 'This session still has running work. Cancel this dialog, stop the work, then delete the session.',
        'error.session-not-found': 'The stored data for this session was not found. It may already be deleted.',
        'error.unsupported-store': 'This profile stores sessions in a form this plugin cannot delete; only JSONL stores are supported.',
        'error.bad-request': 'The session id is invalid.',
        'error.already-deleting': 'This session is already being deleted.',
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
              throw failure
            }
            ctx.contextMenus.notify(t('notice.deleted'), true)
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
         * @param {Error & { code?: string, activity?: readonly string[] }} error - rejected delete call.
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
          const families = [...new Set(error.activity.filter(kind => typeof kind === 'string'))]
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
          const [error, setError] = React.useState('')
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
            if (busy && cardRef.current !== null) cardRef.current.focus()
          }, [busy])
          React.useEffect(() => {
            /**
             * Keep Escape and Tab inside the dialog unless the delete is in flight.
             * @param {KeyboardEvent} event - document key event.
             * @returns {void}
             */
            const onKeyDown = (event) => {
              if (event.defaultPrevented) return
              if (event.key === 'Escape') {
                if (busy) return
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
          }, [busy])
          const confirm = () => {
            if (busy) return
            setBusy(true)
            setError('')
            deleteSession(request.sessionId).then(() => {
              settleDelete(true)
            }).catch((reason) => {
              // A timeout reports an unknown outcome through its notice and closes;
              // every other refusal stays in the dialog.
              if (reason?.code === 'timeout') {
                settleDelete()
                return
              }
              setBusy(false)
              setError(messageOf(reason, translate))
            })
          }
          return createPortal(h('div', { className: 'sdel-root' },
            h('style', null, CSS),
            h('div', { className: 'sdel-mask', 'aria-hidden': true, onClick: () => { if (!busy) settleDelete() } }),
            h('div', {
              ref: cardRef,
              className: 'sdel-card',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-busy': busy,
              'aria-labelledby': 'session-delete-title',
              tabIndex: -1,
            },
              h('div', { className: 'sdel-header' },
                h('h2', { id: 'session-delete-title', className: 'sdel-title' }, translate('confirm.title')),
                h('button', {
                  type: 'button',
                  className: 'sdel-close',
                  'aria-label': translate('confirm.close'),
                  disabled: busy,
                  onClick: () => { if (!busy) settleDelete() },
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
              h('div', { className: 'sdel-actions' },
                h('button', {
                  ref: cancelRef,
                  type: 'button',
                  className: 'sdel-button',
                  disabled: busy,
                  onClick: () => { if (!busy) settleDelete() },
                }, translate('confirm.cancel')),
                h('button', {
                  type: 'button',
                  className: 'sdel-button sdel-danger',
                  disabled: busy,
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

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'session-delete-confirm',
          locale: NS,
        }, DeleteDialog))
      },
    }
  },
})
