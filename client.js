/**
 * Client UI for dsh-model-dispatcher: a JSON configuration form for
 * `routing` + `failover`, rendered in two places —
 *   1. plugins.bundle.config (the bundle's page, inline): the page passes only
 *      `view`, so this half brings its own form through the configForms
 *      service (the same pattern as the official cot-translation bundle);
 *   2. plugins.row.config (the row's configure page): the page owner provides
 *      the `form` prop itself.
 *
 * Buttons are the shared Button atom and colors come from the host theme
 * tokens, so the form follows the light/dark theme. Reset and Save share one
 * row with the same size and button family.
 */
window.__ModuleLoader__.load({
  id: 'dsh-model-dispatcher',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { Button } = require('@deepseek-ai/dsh-client-ui-primitives/client')

    /** Parse draft text into a plain JSON object, or null when invalid. */
    function tryParse(text) {
      try {
        const parsed = JSON.parse(text)
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : null
      } catch (_error) {
        return null
      }
    }

    /** Build the editor component; ownScope backs the bundle page when the owner passes no form. */
    function makeConfigEditor(ownScope) {
      return function ConfigEditor(props) {
        const { view, form } = props

        // All hooks run unconditionally (Rules of Hooks); early returns come after.
        const [own, setOwn] = React.useState(() => ownScope === undefined ? undefined : {
          state: ownScope.getSnapshot(),
          mutate: (ops, revision) => ownScope.mutate(ops, revision),
        })
        const [text, setText] = React.useState('')
        const [saving, setSaving] = React.useState(false)
        const [failed, setFailed] = React.useState(false)
        const [savedOk, setSavedOk] = React.useState(false)
        const initialized = React.useRef(false)

        // Follow the Host config mirror for the own-scope (bundle page) path.
        React.useEffect(() => {
          if (ownScope === undefined) return
          const refresh = () => setOwn({
            state: ownScope.getSnapshot(),
            mutate: (ops, revision) => ownScope.mutate(ops, revision),
          })
          refresh()
          return ownScope.subscribe(refresh)
        }, [ownScope])

        const active = form || own
        const state = active && active.state

        // Seed the draft once, without overwriting the user's edits.
        React.useEffect(() => {
          if (!initialized.current && state && state.value !== undefined) {
            initialized.current = true
            setText(JSON.stringify(state.value, null, 2))
          }
        }, [state && state.value])

        if (view !== 'page') return h('span', null, '任务路由 + 角色路由 + 轮换 + 故障转移')
        if (!active || !state) return h('div', null, '配置不可用')
        if (state.status === 'loading') return h('div', null, '正在加载配置…')
        if (state.status !== 'ready') return h('div', null, '当前配置不可用（插件未启用或未声明配置项）')

        const savedText = state.value === undefined ? '' : JSON.stringify(state.value, null, 2)
        const parsed = tryParse(text)
        const dirty = text !== savedText
        const invalidText = parsed === null
          ? (text.trim() === '' ? '内容不能为空' : 'JSON 解析失败：根节点必须是 JSON 对象')
          : null

        const save = () => {
          if (parsed === null || !dirty) return
          setSaving(true)
          setFailed(false)
          setSavedOk(false)
          void (async () => {
            try {
              const ops = []
              for (const key of ['routing', 'failover']) {
                if (parsed[key] !== undefined) ops.push({ op: 'set', path: [key], value: parsed[key] })
              }
              const ok = ops.length > 0 && await active.mutate(ops, state.revision)
              if (ok) setSavedOk(true)
              else setFailed(true)
            } catch (_error) {
              setFailed(true)
            } finally {
              setSaving(false)
            }
          })()
        }

        // Drop every staged edit: revert the draft to the saved value.
        const discard = () => {
          setText(savedText)
          setFailed(false)
          setSavedOk(false)
        }

        const mono = { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12, lineHeight: 1.5 }
        const notice = { fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)', margin: 0 }

        const status = dirty && invalidText !== null
          ? { text: invalidText, color: 'var(--dsw-alias-state-error-primary)' }
          : failed
            ? { text: '保存失败（可能被配置校验拦截）', color: 'var(--dsw-alias-state-error-primary)' }
            : savedOk
              ? { text: '已保存，热生效', color: 'var(--dsw-alias-state-success-primary)' }
              : null

        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
          !state.writable ? h('p', { role: 'status', style: notice }, '当前配置只读') : null,
          h('p', { style: { ...notice, fontSize: 13 } },
            'routing + failover（JSON 格式）——保存后即时生效，无需重启'),
          h('textarea', {
            value: text,
            onChange: (e) => { setText(e.target.value); setSavedOk(false); setFailed(false) },
            rows: 22,
            disabled: !state.writable || saving,
            spellCheck: false,
            'aria-invalid': (dirty && invalidText !== null) || undefined,
            style: {
              ...mono, width: '100%', boxSizing: 'border-box', padding: 10,
              border: `1px solid var(--dsw-alias-${dirty && invalidText !== null ? 'state-error-primary' : 'border-l2'})`,
              borderRadius: 6,
              background: state.writable ? 'var(--dsw-alias-bg-layer-1)' : 'var(--dsw-alias-bg-layer-2)',
              color: 'var(--dsw-alias-label-primary)',
            },
          }),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h(Button, {
              variant: 'outline', size: 'sm',
              onClick: discard, disabled: saving || !dirty,
            }, '重置'),
            h(Button, {
              variant: 'primary', size: 'sm',
              onClick: save, disabled: !state.writable || !dirty || invalidText !== null || saving,
            }, saving ? '保存中…' : '保存'),
            status !== null
              ? h('span', { role: 'status', style: { fontSize: 12, lineHeight: 1.5, color: status.color, flex: 1, minWidth: 0 } }, status.text)
              : null,
          ),
        )
      }
    }

    return {
      inject: ['slots', 'configForms'],
      apply(ctx) {
        // The bundle page passes no form: bring our own through the shared
        // settings mirror, keyed by this bundle's row/entry id.
        const editor = makeConfigEditor(ctx.configForms.get('model-dispatcher'))
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-model-dispatcher',
        }, editor))
        // The row's configure page: the Plugins page provides the form itself.
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: 'dsh-model-dispatcher#model-dispatcher',
        }, editor))
      },
    }
  },
})
