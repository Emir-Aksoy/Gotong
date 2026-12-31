/**
 * memory-egress-ui.js — 「外部读取」面板(/me 页,记忆出口的成员自助)。
 *
 * 自成一体的模块,与 setting-ops-ui.js 同一种挂法:app.html 里只有一个空壳
 * `#me-memory-egress`,这里负责画和接线。服务端没接这项能力时整块保持隐藏。
 *
 * 三样东西:① 总开关 + 每个来源的三档规则;② 钥匙(生成 / 吊销;明文只在生成那一刻显示);
 * ③ 最近的访问记录。数据全部来自 /api/me/egress*,那组接口只认登录的成员本人。
 *
 * **所有来自服务端的字都用 textContent 写进页面**,从不拼进 innerHTML。记录里的「问题」是
 * 外部 agent 写的,钥匙的名字是人起的——它们在这里只能是字,不能变成标签。
 */
;(function () {
  'use strict'

  const AH = window.Gotong
  const API = '/api/me/egress'

  const L = {
    zh: {
      title: '外部读取',
      intro:
        '让你自己在用的其他 AI 助手(比如 Claude)只读地查阿同记下的东西。默认关闭。对方每次只拿得到几段摘录,拿不到整本;每一次读取都记在下面。心境和财务档案永远不对外提供。',
      memoryNote:
        '「记忆」只给你亲口对阿同说过、被长期留下的原话,从这个功能上线后开始积累;逐轮对话记录、更早的旧记忆、别的程序替你发来的话都不给。「知识库」「任务本」「长任务档案」给的是阿同写下的内容。这几项都不分话题:你聊过的财务、心境也可能在里面。介意的话设成「先问我」或「拒绝」。',
      enable: '允许外部读取',
      rulesTitle: '每个来源怎么给',
      colSource: '来源',
      allow: '放行',
      ask: '先问我',
      deny: '拒绝',
      askHint: (m, n) => `「先问我」:对方申请时你会收到一条消息,同意后 ${m} 分钟内可读。夜里 22:00–07:00 不会打扰你,每把钥匙每天最多问 ${n} 次。`,
      askOff: '这台 hub 没有接待办收件箱,「先问我」这一档暂时用不了。',
      save: '保存规则',
      saved: '已保存',
      keysTitle: '钥匙',
      keysHint: (max, days) => `每个外部助手用一把。最多 ${max} 把,默认 ${days} 天到期,到期或吊销后,下一次请求就不再有效。`,
      keyLabel: '名字(给哪个助手用)',
      keyLabelPh: '比如 Claude',
      keyDays: '有效期(天)',
      issue: '生成钥匙',
      issuedTitle: '这把钥匙只显示这一次,请现在复制:',
      copy: '复制',
      copied: '已复制',
      copyManual: '已选中,请按 Ctrl/⌘+C 复制',
      noKeys: '还没有钥匙。',
      created: '创建',
      expires: '到期',
      expired: '已过期',
      lastUsed: '上次使用',
      never: '还没用过',
      revoke: '吊销',
      revokeConfirm: (name) => `吊销「${name}」?用它的助手会立刻连不上。`,
      howTitle: '怎么连',
      howUrl: '地址:',
      howHeader: '请求头:Authorization: Bearer <钥匙>',
      howClaudeCode: '在 Claude Code 里:',
      howCloud:
        '云端的助手(Claude 网页版、手机版等)是从它们的服务器连过来的,要求这个地址是公网可达的 HTTPS(443 端口)。hub 只在本机或内网时,它们连不上;本机上的 Claude Code 可以。',
      logTitle: '最近的记录',
      refresh: '刷新',
      noLog: '还没有记录。',
      colTime: '时间',
      colKey: '钥匙',
      colWhat: '动作',
      colSources: '来源',
      colResult: '结果',
      you: '你',
      loadFailed: (s) => `读取失败(${s})`,
      failed: (e) => `没有成功:${e}`,
      tools: { search_memory: '搜索', read_memory: '读取', request_access: '申请', unknown: '不认识的工具', policy: '改规则', key: '钥匙' },
      outcomes: {
        ok: '已给出',
        not_found: '没找到',
        rate_limited: '被限流',
        budget_exhausted: '当天额度用完',
        unavailable: '暂时读不到',
        invalid: '参数不对',
        ask_sent: '已发给你',
        ask_pending: '等你答复',
        ask_granted: '已在放行中',
        ask_denied: '冷却中(你拒绝过)',
        ask_quiet_hours: '免打扰时段,没发',
        ask_limit_reached: '当天次数用完',
        ask_refused: '不可申请',
        approved: '你同意了',
        denied: '你拒绝了',
        expired: '同意时已过期',
        not_owner: '已失效',
        void: '已失效',
        saved_on: '已开启',
        saved_off: '已关闭',
        issued: '已生成',
        revoked: '已吊销',
      },
      bytes: (n) => `${n} 字节`,
    },
    en: {
      title: 'External access',
      intro:
        'Let other AI assistants you use yourself (Claude, for example) read what Atong has noted, read-only. Off by default. They get a few excerpts per call, never a whole document, and every read is listed below. The mood and finance dossiers are never shared.',
      memoryNote:
        '"Memory" gives only what you told Atong yourself, verbatim, and that it kept long-term, starting from when this feature went live. Turn-by-turn transcripts, older memories and text sent by programs on your behalf are not given. Knowledge, tasks and long-run files give what Atong wrote down. None of these are filtered by topic: money and mood may be in them. If that matters, set them to "Ask me" or "Deny".',
      enable: 'Allow external access',
      rulesTitle: 'What each source gives',
      colSource: 'Source',
      allow: 'Allow',
      ask: 'Ask me',
      deny: 'Deny',
      askHint: (m, n) => `"Ask me": you get a message when the assistant asks; approving opens it for ${m} minutes. No messages between 22:00 and 07:00, and at most ${n} asks per key per day.`,
      askOff: 'This hub has no task inbox wired, so "Ask me" is not available.',
      save: 'Save rules',
      saved: 'Saved',
      keysTitle: 'Keys',
      keysHint: (max, days) => `One per assistant. Up to ${max} keys, ${days} days by default; a key stops working the moment it expires or is revoked.`,
      keyLabel: 'Name (which assistant)',
      keyLabelPh: 'e.g. Claude',
      keyDays: 'Valid for (days)',
      issue: 'Create key',
      issuedTitle: 'This key is shown once. Copy it now:',
      copy: 'Copy',
      copied: 'Copied',
      copyManual: 'Selected — press Ctrl/⌘+C to copy',
      noKeys: 'No keys yet.',
      created: 'Created',
      expires: 'Expires',
      expired: 'expired',
      lastUsed: 'Last used',
      never: 'never',
      revoke: 'Revoke',
      revokeConfirm: (name) => `Revoke "${name}"? The assistant using it is refused from its next request on.`,
      howTitle: 'How to connect',
      howUrl: 'URL:',
      howHeader: 'Header: Authorization: Bearer <key>',
      howClaudeCode: 'In Claude Code:',
      howCloud:
        'Cloud assistants (Claude on the web or phone) connect from their own servers, so this URL must be reachable from the internet over HTTPS on port 443. A hub on your own machine or LAN is not; Claude Code on the same machine is fine.',
      logTitle: 'Recent activity',
      refresh: 'Refresh',
      noLog: 'Nothing yet.',
      colTime: 'Time',
      colKey: 'Key',
      colWhat: 'Action',
      colSources: 'Sources',
      colResult: 'Result',
      you: 'You',
      loadFailed: (s) => `Could not load (${s})`,
      failed: (e) => `Did not work: ${e}`,
      tools: { search_memory: 'Search', read_memory: 'Read', request_access: 'Ask', unknown: 'Unknown tool', policy: 'Rules', key: 'Key' },
      outcomes: {
        ok: 'returned',
        not_found: 'not found',
        rate_limited: 'rate limited',
        budget_exhausted: 'daily budget used up',
        unavailable: 'unavailable',
        invalid: 'bad request',
        ask_sent: 'sent to you',
        ask_pending: 'waiting for you',
        ask_granted: 'already open',
        ask_denied: 'cooling down (you declined)',
        ask_quiet_hours: 'quiet hours, not sent',
        ask_limit_reached: 'daily asks used up',
        ask_refused: 'cannot be requested',
        approved: 'you approved',
        denied: 'you declined',
        expired: 'expired before you approved',
        not_owner: 'lapsed',
        void: 'lapsed',
        saved_on: 'turned on',
        saved_off: 'turned off',
        issued: 'created',
        revoked: 'revoked',
      },
      bytes: (n) => `${n} bytes`,
    },
  }
  function T() { return L[AH && AH.lang === 'en' ? 'en' : 'zh'] }

  /** 建一个元素。`text` 一律走 textContent。 */
  function h(tag, props, kids) {
    const el = document.createElement(tag)
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'text') el.textContent = v
      else if (k === 'class') el.className = v
      else if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn)
      else if (v === true) el.setAttribute(k, '')
      else if (v !== false && v != null) el.setAttribute(k, String(v))
    }
    for (const kid of kids || []) if (kid) el.appendChild(kid)
    return el
  }
  function fmt(ms) {
    try { return new Date(ms).toLocaleString() } catch (_) { return String(ms) }
  }

  let state = null // 最近一次 GET /api/me/egress 的结果
  let rows = []
  let draft = null // 还没保存的规则 { enabled, sources: {id: verdict} }
  let fresh = null // 刚生成的钥匙(明文)——只活在这一次页面里
  let note = { text: '', kind: '' }

  function host() { return document.getElementById('me-memory-egress') }

  async function call(method, path, body) {
    const r = await fetch(API + path, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    let json = null
    try { json = await r.json() } catch (_) { /* 空响应 */ }
    if (!r.ok) throw new Error((json && json.error) || 'HTTP ' + r.status)
    return json
  }

  function adopt(overview) {
    state = overview
    draft = { enabled: overview.enabled, sources: {} }
    for (const s of overview.sources) draft.sources[s.id] = s.verdict
  }

  // keepDraft:钥匙操作、刷新记录之后重读总览,但成员在规则表上还没保存的改动要留着。
  async function load(keepDraft) {
    const el = host()
    if (!el) return
    try {
      const j = await call('GET', '')
      if (!j || !j.available) { el.hidden = true; return }
      const mine = keepDraft ? draft : null
      adopt(j)
      if (mine) draft = mine
      rows = (await call('GET', '/log?limit=50')).rows || []
      el.hidden = false
      render()
    } catch (err) {
      el.hidden = false
      el.replaceChildren(h('p', { class: 'me-meta', text: T().loadFailed(err.message) }))
    }
  }

  function say(text, kind) { note = { text, kind: kind || '' }; render() }

  async function savePolicy() {
    try {
      adopt(await call('PUT', '/policy', draft))
      rows = (await call('GET', '/log?limit=50')).rows || []
      say(T().saved, 'ok')
    } catch (err) { say(T().failed(err.message), 'error') }
  }

  async function issueKey(label, days) {
    try {
      fresh = await call('POST', '/keys', { label, days })
      note = { text: '', kind: '' }
      await load(true)
    } catch (err) { say(T().failed(err.message), 'error') }
  }

  async function revokeKey(key) {
    if (!confirm(T().revokeConfirm(key.label))) return
    try {
      await call('DELETE', '/keys/' + encodeURIComponent(key.id))
      if (fresh && fresh.id === key.id) fresh = null
      note = { text: '', kind: '' }
      await load(true)
    } catch (err) { say(T().failed(err.message), 'error') }
  }

  function rulesTable(t) {
    const body = state.sources.map((s) => {
      const cell = (verdict, disabled) =>
        h('td', {}, [
          h('input', {
            type: 'radio',
            name: 'egress-' + s.id,
            value: verdict,
            'aria-label': s.label + ' · ' + t[verdict],
            checked: draft.sources[s.id] === verdict,
            disabled: disabled,
            on: { change: () => { draft.sources[s.id] = verdict } },
          }),
        ])
      return h('tr', {}, [h('th', { scope: 'row', text: s.label }), cell('allow'), cell('ask', !state.askAvailable), cell('deny')])
    })
    return h('table', { class: 'egress-rules' }, [
      h('thead', {}, [h('tr', {}, [h('th', { text: t.colSource }), h('th', { text: t.allow }), h('th', { text: t.ask }), h('th', { text: t.deny })])]),
      h('tbody', {}, body),
    ])
  }

  function keysBlock(t) {
    const now = Date.now()
    const list = state.keys.length
      ? state.keys.map((k) =>
          h('div', { class: 'egress-key' }, [
            h('strong', { text: k.label }),
            h('span', {
              class: 'me-meta',
              text:
                ` ${t.created} ${fmt(k.createdAt)} · ${t.expires} ${fmt(k.expiresAt)}${k.expiresAt <= now ? '(' + t.expired + ')' : ''}` +
                ` · ${t.lastUsed} ${k.lastUsedAt ? fmt(k.lastUsedAt) : t.never}`,
            }),
            h('button', { type: 'button', class: 'me-secondary-btn me-danger-btn', text: t.revoke, on: { click: () => revokeKey(k) } }),
          ]),
        )
      : [h('p', { class: 'me-meta', text: t.noKeys })]

    const label = h('input', { type: 'text', id: 'egress-key-label', maxlength: 24, placeholder: t.keyLabelPh, autocomplete: 'off' })
    const days = h('input', { type: 'number', id: 'egress-key-days', min: 1, max: state.limits.keyMaxDays, value: state.limits.keyDefaultDays })
    const form = h('div', { class: 'egress-key-form' }, [
      h('label', { for: 'egress-key-label', text: t.keyLabel }),
      label,
      h('label', { for: 'egress-key-days', text: t.keyDays }),
      days,
      h('button', {
        type: 'button',
        class: 'me-primary-btn',
        text: t.issue,
        on: { click: () => issueKey(label.value, days.value === '' ? undefined : Number(days.value)) },
      }),
    ])

    const shown = fresh
      ? h('div', { class: 'egress-fresh' }, [
          h('p', { text: t.issuedTitle }),
          h('code', { id: 'egress-fresh-key', text: fresh.key }),
          h('button', {
            type: 'button',
            class: 'me-secondary-btn',
            text: t.copy,
            on: {
              click: (ev) => {
                const btn = ev.currentTarget
                const done = () => { btn.textContent = t.copied }
                // 非 HTTPS 的内网地址上没有剪贴板接口:选中那串字,请成员自己按复制。
                const manual = () => {
                  const code = document.getElementById('egress-fresh-key')
                  const sel = window.getSelection()
                  if (code && sel) sel.selectAllChildren(code)
                  btn.textContent = t.copyManual
                }
                if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(fresh.key).then(done, manual)
                else manual()
              },
            },
          }),
        ])
      : null

    // `shown` 没有时是 null;replaceChildren 会把 null 画成「null」四个字,所以这里滤掉。
    return [
      h('h3', { class: 'me-meta', text: t.keysTitle }),
      h('p', { class: 'me-meta', text: t.keysHint(state.limits.keysMax, state.limits.keyDefaultDays) }),
      shown,
      ...list,
      form,
    ].filter(Boolean)
  }

  function howBlock(t) {
    const url = location.origin + (state.endpointPath || '/mcp/memory')
    return h('details', { class: 'egress-how' }, [
      h('summary', { text: t.howTitle }),
      h('p', { class: 'me-meta' }, [document.createTextNode(t.howUrl + ' '), h('code', { text: url })]),
      h('p', { class: 'me-meta', text: t.howHeader }),
      h('p', { class: 'me-meta', text: t.howClaudeCode }),
      h('pre', { class: 'egress-cmd', text: `claude mcp add --transport http atong-memory ${url} --header "Authorization: Bearer <${AH && AH.lang === 'en' ? 'key' : '钥匙'}>"` }),
      h('p', { class: 'me-meta', text: t.howCloud }),
    ])
  }

  function logBlock(t) {
    const names = Object.fromEntries(state.sources.map((s) => [s.id, s.label]))
    const table = rows.length
      ? h('table', { class: 'egress-log' }, [
          h('thead', {}, [h('tr', {}, [t.colTime, t.colKey, t.colWhat, t.colSources, t.colResult].map((c) => h('th', { text: c })))]),
          h('tbody', {}, rows.map((r) => {
            const what = (t.tools[r.tool] || r.tool) + (r.query ? ':' + r.query : '')
            const result = (t.outcomes[r.outcome] || r.outcome) + (r.bytes ? ' · ' + t.bytes(r.bytes) : '')
            // 鼠标停在这一行上能看到具体是哪几条(id);不占版面。
            return h('tr', { title: (r.ids || []).join('\n') || null }, [
              h('td', { text: fmt(Date.parse(r.at)) }),
              h('td', { text: r.label || t.you }),
              h('td', { text: what }),
              h('td', { text: (r.sources || []).map((s) => names[s] || s).join('、') }),
              h('td', { text: result }),
            ])
          })),
        ])
      : h('p', { class: 'me-meta', text: t.noLog })
    return [
      h('h3', { class: 'me-meta', text: t.logTitle }),
      h('button', { type: 'button', class: 'me-secondary-btn', text: t.refresh, on: { click: () => load(true) } }),
      h('div', { class: 'egress-log-wrap' }, [table]),
    ]
  }

  function render() {
    const el = host()
    if (!el || !state) return
    const t = T()
    const toggle = h('input', {
      type: 'checkbox',
      id: 'egress-enabled',
      checked: draft.enabled,
      on: { change: (ev) => { draft.enabled = ev.currentTarget.checked } },
    })
    el.replaceChildren(
      h('h2', { text: t.title }),
      h('p', { class: 'me-meta', text: t.intro }),
      h('label', { class: 'egress-toggle', for: 'egress-enabled' }, [toggle, document.createTextNode(' ' + t.enable)]),
      h('h3', { class: 'me-meta', text: t.rulesTitle }),
      rulesTable(t),
      h('p', { class: 'me-meta', text: t.memoryNote }),
      h('p', { class: 'me-meta', text: state.askAvailable ? t.askHint(state.limits.windowMinutes, state.limits.asksPerDay) : t.askOff }),
      h('div', { class: 'me-own-agent-actions' }, [
        h('button', { type: 'button', class: 'me-primary-btn', text: t.save, on: { click: () => savePolicy() } }),
        h('span', { class: 'me-status ' + note.kind, id: 'egress-status', text: note.text }),
      ]),
      ...keysBlock(t),
      howBlock(t),
      ...logBlock(t),
    )
  }

  function init() {
    if (!host()) return
    let loaded = false
    const maybeLoad = () => {
      if (document.body.dataset.activeTab === 'home' && !loaded) { loaded = true; load() }
    }
    new MutationObserver(maybeLoad).observe(document.body, { attributes: true, attributeFilter: ['data-active-tab'] })
    maybeLoad()
    if (AH && typeof AH.onLangChange === 'function') AH.onLangChange(() => render())
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init)
  else init()
})()
