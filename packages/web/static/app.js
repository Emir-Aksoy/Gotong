/* Gotong — unified SPA orchestrator (C1).
 *
 * Boot order:
 *   1. Read the server-injected role meta (`<meta name="x-gotong-role">`).
 *      Possible values:
 *        ''                 — anonymous (no v4 cookie or session expired)
 *        'owner'|'admin'    — full admin shell available
 *        'member'|'viewer'  — home + settings only
 *   2. If anonymous → render login shell, attach submit handler.
 *   3. Else → reveal tabbar + apply data-roles visibility filter,
 *      wire home + settings tabs, and for owner/admin lazy-load
 *      admin.js + identity-ui.js (they target #managed-agents etc.
 *      and would no-op for member/viewer).
 *
 * Security note: the role meta is render hint only. Every API call is
 * gated server-side; faking the meta gets you a visually broken page
 * but not access to a route you're not entitled to. This is the same
 * "client renders, server enforces" pattern admin.js has always used.
 */
(() => {
  const ROLE_META = document.querySelector('meta[name="x-gotong-role"]')
  const role = (ROLE_META?.getAttribute('content') || '').trim()
  const ROLE_LABELS = () => ({
    owner: t('meRoleOwner'),
    admin: t('meRoleAdmin'),
    member: t('meRoleMember'),
    viewer: t('meRoleViewer'),
  })
  const ADMIN_OR_OWNER = role === 'owner' || role === 'admin'
  const SIGNED_IN = role === 'owner' || role === 'admin' || role === 'member' || role === 'viewer'
  // DEPLOY-C followup — server-injected "first-run bootstrap window open"
  // hint (see app.html). Read synchronously so the signed-in boot below can
  // decide to enter the wizard WITHOUT a blocking flag fetch before first
  // paint on every normal boot. Strictly '1' — any other content (including
  // an unreplaced placeholder in a raw static serve) means "not pending".
  const BOOTSTRAP_META = document.querySelector('meta[name="x-gotong-bootstrap"]')
  const BOOTSTRAP_PENDING = (BOOTSTRAP_META?.getAttribute('content') || '').trim() === '1'

  // ---- DOM helpers ------------------------------------------------------
  const $ = (sel) => document.querySelector(sel)
  const $$ = (sel) => Array.from(document.querySelectorAll(sel))
  const setText = (sel, txt) => { const el = $(sel); if (el) el.textContent = txt }
  const show = (el) => { if (el) el.hidden = false }
  const hide = (el) => { if (el) el.hidden = true }

  // ---- Shared formatters from app-core.js's window.Gotong -------------
  // escapeHtml is aliased to the historical local name `escape`; formatBytes
  // is the guarded copy. R14 — these were 3 duplicated local defs.
  const { escapeHtml: escape, formatBytes, formatTs } = window.Gotong

  // ---- i18n translator (REL-7) -----------------------------------------
  // Reads window.Gotong.t on every call (it's a live getter that flips on
  // setLang), so dynamic panels render in the current language and re-render
  // correctly when the toggle fires. Function-form keys (interpolation) are
  // invoked with the passed args; plain-string keys ignore extra args.
  const t = (key, ...args) => {
    const v = window.Gotong.t[key]
    return typeof v === 'function' ? v(...args) : v ?? key
  }

  // Bind a listener to a STATIC element exactly once, even if the binding
  // call runs again (REL-7 — onLangChange re-runs renderHome/renderSettings
  // to re-render dynamic panels in the new language; without this guard each
  // toggle would stack a duplicate listener on the static buttons/forms).
  // Delegated containers (#me-inbox-list etc.) are static too, so the same
  // single-flag guard fits — each listed element carries exactly one binding.
  function bindOnce(el, type, handler) {
    if (!el || el.dataset.boundOnce === '1') return
    el.dataset.boundOnce = '1'
    el.addEventListener(type, handler)
  }

  // ---- ease-of-use ⑨-M2 (A2) — "how to get a key" illustrated guide -----
  //
  // The single biggest first-run wall for a non-technical user isn't picking a
  // provider — it's "I have no idea how to obtain that key". This renders a
  // collapsible, per-provider step list (sign up → top up → create → copy)
  // right under each provider <select>, plus a prominent link to the official
  // key page (the user opens it in their own browser — we never navigate for
  // them). Steps are inline-bilingual so the flat i18n dict stays lean; the
  // chrome (summary / link label) lives in the dict like everything else.
  //
  // Real official destinations (verified): DeepSeek / Anthropic / OpenAI key
  // pages. Unknown provider → body cleared (no guide), never throws.
  const KEY_PROVIDER_GUIDES = {
    deepseek: {
      url: 'https://platform.deepseek.com/api_keys',
      zh: {
        steps: [
          '打开 platform.deepseek.com，用手机号或邮箱注册并登录',
          '进入「充值 / Top up」，最低约 ¥1 起，按量计费很便宜',
          '左侧打开「API keys」→ 点「创建 API key」',
          '复制以 sk- 开头的密钥，粘到下面的输入框',
        ],
      },
      en: {
        steps: [
          'Sign up and log in at platform.deepseek.com',
          'Open "Top up" — pay-as-you-go starts around ¥1, very cheap',
          'Open "API keys" in the sidebar → "Create API key"',
          'Copy the key starting with sk- and paste it below',
        ],
      },
    },
    anthropic: {
      url: 'https://console.anthropic.com/settings/keys',
      zh: {
        steps: [
          '打开 console.anthropic.com，注册并登录',
          '在「Billing」里充值或绑定信用卡（按量计费）',
          '打开「Settings → API keys」→ 点「Create Key」',
          '复制以 sk-ant- 开头的密钥，粘到下面',
        ],
      },
      en: {
        steps: [
          'Sign up and log in at console.anthropic.com',
          'Add credit or a card under "Billing" (pay-as-you-go)',
          'Open "Settings → API keys" → "Create Key"',
          'Copy the key starting with sk-ant- and paste it below',
        ],
      },
    },
    openai: {
      url: 'https://platform.openai.com/api-keys',
      zh: {
        steps: [
          '打开 platform.openai.com，注册并登录',
          '在「Billing」里充值（预付额度，按量扣）',
          '打开「API keys」→ 点「Create new secret key」',
          '复制以 sk- 开头的密钥，粘到下面（只显示一次，记得保存）',
        ],
      },
      en: {
        steps: [
          'Sign up and log in at platform.openai.com',
          'Add prepaid credit under "Billing"',
          'Open "API keys" → "Create new secret key"',
          'Copy the key starting with sk- and paste it below (shown once)',
        ],
      },
    },
  }

  // Render the guide body for a provider into bodyEl. Reads the live language
  // (window.Gotong.lang) so a toggle re-renders correctly via refreshKeyGuides.
  function renderKeyGuide(bodyEl, provider) {
    if (!bodyEl) return
    const guide = KEY_PROVIDER_GUIDES[provider]
    if (!guide) { bodyEl.innerHTML = ''; return }
    const lang = (window.Gotong && window.Gotong.lang) || 'zh'
    const g = guide[lang] || guide.zh
    const steps = g.steps.map((s) => `<li>${escape(s)}</li>`).join('')
    bodyEl.innerHTML =
      `<ol class="key-guide-steps">${steps}</ol>` +
      `<a class="key-guide-link" href="${escape(guide.url)}" target="_blank" rel="noopener noreferrer">${escape(t('keyGuideOpenLink'))}</a>` +
      `<div class="key-guide-url">${escape(guide.url)}</div>`
  }

  // Wire a provider <select> to its guide body: bindOnce the change handler
  // (re-render on provider switch) + render once for the current value.
  function wireKeyGuide(selectId, bodyId) {
    const sel = document.getElementById(selectId)
    const body = document.getElementById(bodyId)
    if (!sel || !body) return
    bindOnce(sel, 'change', () => renderKeyGuide(body, sel.value))
    renderKeyGuide(body, sel.value)
  }

  // Re-render any present guide bodies in the current language. Registered as
  // an always-on (not SIGNED_IN-gated) lang subscriber so the setup wizard
  // (pre-login shell) re-renders too. No-ops when neither guide is mounted.
  function refreshKeyGuides() {
    const pairs = [
      ['setup-key-form', 'setup-key-guide-body'],
      ['me-cred-provider', 'me-cred-guide-body'],
    ]
    for (const [selId, bodyId] of pairs) {
      const body = document.getElementById(bodyId)
      if (!body) continue
      // setup uses <select name="provider"> inside the form; me-cred uses an id.
      const sel = selId === 'setup-key-form'
        ? document.querySelector('#setup-key-form select[name="provider"]')
        : document.getElementById(selId)
      if (sel) renderKeyGuide(body, sel.value)
    }
  }
  if (window.Gotong && typeof window.Gotong.onLangChange === 'function') {
    window.Gotong.onLangChange(refreshKeyGuides)
  }

  // ---- Apply role visibility filter ------------------------------------
  // Hide every [data-roles] element whose role list doesn't include the
  // viewer. Anonymous viewers get `data-roles="anonymous"` matches only.
  function applyRoleVisibility() {
    const visibleSet = SIGNED_IN ? new Set([role]) : new Set(['anonymous'])
    $$('[data-roles]').forEach((el) => {
      const allowed = (el.dataset.roles || '').split(',').map((s) => s.trim()).filter(Boolean)
      const shouldShow = allowed.some((r) => visibleSet.has(r))
      if (!shouldShow) {
        el.hidden = true
      } else {
        el.hidden = false
      }
    })
  }

  // ---- Role badge + subtitle -------------------------------------------
  function renderRoleBadge() {
    const badge = $('#role-badge')
    const subtitle = $('#role-subtitle')
    if (!SIGNED_IN) {
      if (badge) badge.textContent = ''
      if (subtitle) subtitle.textContent = t('meNotSignedIn')
      return
    }
    if (badge) {
      badge.textContent = ROLE_LABELS()[role] || role
      badge.classList.add(`role-${role}`)
    }
    if (subtitle) {
      subtitle.textContent =
        role === 'owner' || role === 'admin' ? t('meSubtitleAdmin') : t('meSubtitleMember')
    }
  }

  // ---- A2.3 — first-time setup wizard ----------------------------------
  //
  // Detect whether we're in bootstrap mode (single user, no password yet).
  // If yes, show the wizard instead of the login form. Resolves to true
  // when the SPA continues with the wizard (caller should NOT also
  // attach the login form).
  async function maybeStartSetupWizard() {
    try {
      const r = await fetch('/api/setup/needs-bootstrap')
      if (!r.ok) return false
      const j = await r.json()
      if (!j?.bootstrap) return false
    } catch {
      return false
    }
    // Bootstrap mode — hide login shell, show wizard.
    const loginShell = document.getElementById('login-shell')
    const wizard = document.getElementById('setup-wizard')
    if (loginShell) loginShell.hidden = true
    if (wizard) wizard.hidden = false
    attachSetupForm()
    return true
  }

  function attachSetupForm() {
    const form = document.getElementById('setup-form')
    if (!form) return
    const status = document.getElementById('setup-status')
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      status.className = 'login-status'
      status.textContent = t('meSetupSettingUp')
      const fd = new FormData(form)
      const password = String(fd.get('password') || '')
      const confirm = String(fd.get('confirm') || '')
      if (password !== confirm) {
        status.className = 'login-status error'
        status.textContent = t('meSetupPwMismatch')
        return
      }
      if (password.length < 12) {
        status.className = 'login-status error'
        status.textContent = t('meSetupPwTooShort')
        return
      }
      try {
        const r = await fetch('/api/setup/owner-password', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password }),
        })
        if (!r.ok) {
          const j = await r.json().catch(() => ({}))
          status.className = 'login-status error'
          status.textContent = j?.error || t('meSetupFailedHttp', r.status)
          return
        }
        status.className = 'login-status ok'
        status.textContent = t('meSetupDone')
        // ease-of-use ②-M1 — instead of reloading straight to login,
        // advance to the optional LLM-key step. The owner can set a key
        // (so their first agent has one) or skip to the login screen.
        revealKeyStep(form)
      } catch (err) {
        status.className = 'login-status error'
        status.textContent = t('meSetupFailedErr', err?.message || err)
      }
    })
  }

  // ease-of-use ②-M1 — first-run LLM key step (the second wizard panel).
  //
  // The select's value is a friendly provider name; we map it to the
  // (provider tag, baseURL) the host's key resolver expects. DeepSeek uses
  // the `openai-compatible` umbrella tag + its OpenAI-compatible /v1 base —
  // a managed DeepSeek agent (provider: openai-compatible) then resolves
  // this org key via the org-pool tier.
  const SETUP_KEY_PRESETS = {
    deepseek: { provider: 'openai-compatible', baseURL: 'https://api.deepseek.com/v1', label: 'DeepSeek' },
    anthropic: { provider: 'anthropic', label: 'Anthropic' },
    openai: { provider: 'openai', label: 'OpenAI' },
  }

  // 部署摩擦 ⑤ — model prefills for the first-agent step. Per the 2026-07-26
  // decision: ONLY DeepSeek gets a default (`deepseek-chat` is the repo-wide
  // template convention and has been stable for years); Anthropic/OpenAI
  // model names churn, so a baked-in default would rot into "first message
  // 404s" — those stay hand-typed.
  const SETUP_AGENT_MODEL_DEFAULTS = { deepseek: 'deepseek-chat', anthropic: '', openai: '' }

  function revealKeyStep(pwForm) {
    const keyForm = document.getElementById('setup-key-form')
    if (!keyForm) { window.location.reload(); return }
    // Hide the (now-done) password form, reveal the key step.
    if (pwForm) pwForm.hidden = true
    keyForm.hidden = false
    attachKeyForm(keyForm)
    const apiKey = keyForm.querySelector('input[name="apiKey"]')
    if (apiKey) apiKey.focus()
  }

  function attachKeyForm(keyForm) {
    if (keyForm.dataset.bound === '1') return
    keyForm.dataset.bound = '1'
    // ⑨-M2 — wire the "how to get a key" guide to the provider select (the
    // setup select has no id, so target it within the form by name).
    const provSel = keyForm.querySelector('select[name="provider"]')
    const guideBody = document.getElementById('setup-key-guide-body')
    if (provSel && guideBody) {
      bindOnce(provSel, 'change', () => renderKeyGuide(guideBody, provSel.value))
      renderKeyGuide(guideBody, provSel.value)
    }
    const status = document.getElementById('setup-key-status')
    const skipBtn = document.getElementById('setup-key-skip')
    // Skip → advance to the (also optional) agent step, then IM. 部署摩擦 ⑤:
    // the wizard order is password → key → agent → IM.
    if (skipBtn) {
      skipBtn.addEventListener('click', () => { revealAgentStep(keyForm) })
    }
    // ease-of-use ①TC — "test connection" probes the typed key WITHOUT saving
    // it, so a wrong key / wrong provider / empty balance is caught here. Maps
    // the friendly provider choice through SETUP_KEY_PRESETS (so DeepSeek's
    // openai-compatible baseURL is sent, not api.openai.com), POSTs the
    // loopback-only setup probe, and renders the verdict via the shared
    // describeKeyTest() words map (one source of truth with the admin form).
    const testBtn = document.getElementById('setup-key-test')
    if (testBtn) {
      testBtn.addEventListener('click', async () => {
        const fd = new FormData(keyForm)
        const choice = String(fd.get('provider') || 'deepseek')
        const apiKey = String(fd.get('apiKey') || '').trim()
        const preset = SETUP_KEY_PRESETS[choice] || SETUP_KEY_PRESETS.deepseek
        if (!apiKey) {
          status.className = 'login-status error'
          status.textContent = t('testConnNeedKey')
          return
        }
        status.className = 'login-status'
        status.textContent = t('testConnTesting')
        testBtn.disabled = true
        try {
          const r = await fetch('/api/setup/test-llm-key', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              provider: preset.provider,
              apiKey,
              ...(preset.baseURL ? { baseURL: preset.baseURL } : {}),
            }),
          })
          if (!r.ok) {
            const j = await r.json().catch(() => ({}))
            status.className = 'login-status error'
            status.textContent = j?.error || t('meSetupFailedHttp', r.status)
            return
          }
          const d = window.Gotong.describeKeyTest(await r.json())
          status.className = 'login-status ' + (d.level === 'ok' ? 'ok' : 'error')
          status.textContent = d.text
        } catch (err) {
          status.className = 'login-status error'
          status.textContent = t('meSetupFailedErr', err?.message || err)
        } finally {
          testBtn.disabled = false
        }
      })
    }
    keyForm.addEventListener('submit', async (e) => {
      e.preventDefault()
      const fd = new FormData(keyForm)
      const choice = String(fd.get('provider') || 'deepseek')
      const apiKey = String(fd.get('apiKey') || '').trim()
      const preset = SETUP_KEY_PRESETS[choice] || SETUP_KEY_PRESETS.deepseek
      if (!apiKey) {
        status.className = 'login-status error'
        status.textContent = t('setupKeyNeed')
        return
      }
      status.className = 'login-status'
      status.textContent = t('setupKeySaving')
      try {
        const r = await fetch('/api/setup/owner-llm-key', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            provider: preset.provider,
            apiKey,
            ...(preset.baseURL ? { baseURL: preset.baseURL } : {}),
            label: preset.label,
          }),
        })
        if (!r.ok) {
          const j = await r.json().catch(() => ({}))
          status.className = 'login-status error'
          status.textContent = j?.error || t('meSetupFailedHttp', r.status)
          return
        }
        status.className = 'login-status ok'
        status.textContent = t('setupKeySaved')
        setTimeout(() => { revealAgentStep(keyForm) }, 700)
      } catch (err) {
        status.className = 'login-status error'
        status.textContent = t('meSetupFailedErr', err?.message || err)
      }
    })
  }

  // 部署摩擦 ⑤ — first-run agent step (the third wizard panel). Creates the
  // first chat-capable agent (the row the butler folds onto) via the
  // loopback-only setup route, so an IM message actually gets answered when
  // the wizard ends. Both exits (create / skip) advance to the IM step.
  function revealAgentStep(prevForm) {
    const agentForm = document.getElementById('setup-agent-form')
    if (!agentForm) { revealImStep(prevForm); return }
    if (prevForm) prevForm.hidden = true
    agentForm.hidden = false
    attachAgentForm(agentForm)
  }

  function attachAgentForm(agentForm) {
    if (agentForm.dataset.bound === '1') return
    agentForm.dataset.bound = '1'
    const status = document.getElementById('setup-agent-status')
    const provSel = document.getElementById('setup-agent-provider')
    const modelInput = agentForm.querySelector('input[name="model"]')
    // Inherit the key step's provider choice (that's the org key this agent
    // will resolve), then keep the model prefill in sync with the selection.
    const keyForm = document.getElementById('setup-key-form')
    const keyChoice = keyForm?.querySelector('select[name="provider"]')?.value
    if (provSel && keyChoice) provSel.value = keyChoice
    const syncModel = () => {
      if (!modelInput || !provSel) return
      modelInput.value = SETUP_AGENT_MODEL_DEFAULTS[provSel.value] ?? ''
    }
    if (provSel) bindOnce(provSel, 'change', syncModel)
    syncModel()
    const skipBtn = document.getElementById('setup-agent-skip')
    if (skipBtn) {
      skipBtn.addEventListener('click', () => { revealImStep(agentForm) })
    }
    agentForm.addEventListener('submit', async (e) => {
      e.preventDefault()
      const fd = new FormData(agentForm)
      const choice = String(provSel?.value || 'deepseek')
      const preset = SETUP_KEY_PRESETS[choice] || SETUP_KEY_PRESETS.deepseek
      const model = String(fd.get('model') || '').trim()
      const name = String(fd.get('name') || '').trim()
      if (!model) {
        status.className = 'login-status error'
        status.textContent = t('setupAgentNeedModel')
        return
      }
      status.className = 'login-status'
      status.textContent = t('setupAgentSaving')
      try {
        const r = await fetch('/api/setup/first-agent', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            provider: preset.provider,
            model,
            ...(name ? { name } : {}),
            ...(preset.baseURL ? { baseURL: preset.baseURL } : {}),
            label: preset.label,
          }),
        })
        const j = await r.json().catch(() => ({}))
        if (!r.ok) {
          status.className = 'login-status error'
          status.textContent = j?.error || t('meSetupFailedHttp', r.status)
          return
        }
        status.className = 'login-status ok'
        status.textContent = j?.existing
          ? t('setupAgentExisting')
          : (j?.spawned ? t('setupAgentLive') : t('setupAgentSavedRestart'))
        setTimeout(() => { revealImStep(agentForm) }, 900)
      } catch (err) {
        status.className = 'login-status error'
        status.textContent = t('meSetupFailedErr', err?.message || err)
      }
    })
  }

  // DEPLOY-B2 — first-run IM step (the fourth wizard panel). Saves the bot
  // credential to the org vault and hot-starts the bridge, so "paste the
  // token → the bot answers" happens inside the wizard, no restart. Both
  // exits (save / skip) reload to the login screen.
  function revealImStep(prevForm) {
    const imForm = document.getElementById('setup-im-form')
    if (!imForm) { window.location.reload(); return }
    if (prevForm) prevForm.hidden = true
    imForm.hidden = false
    attachImForm(imForm)
  }

  function attachImForm(imForm) {
    if (imForm.dataset.bound === '1') return
    imForm.dataset.bound = '1'
    const status = document.getElementById('setup-im-status')
    const skipBtn = document.getElementById('setup-im-skip')
    if (skipBtn) {
      skipBtn.addEventListener('click', () => { window.location.reload() })
    }
    // Platform choice toggles which credential fields show: telegram is one
    // token; lark is appId + appSecret (the same split the backend stores).
    // style.display, not the hidden attribute — the login-card's `label {
    // display:block }` rule outweighs the UA's `[hidden]` style.
    const platSel = document.getElementById('setup-im-platform')
    const tokenLabel = document.getElementById('setup-im-token-label')
    const appIdLabel = document.getElementById('setup-im-appid-label')
    const appSecretLabel = document.getElementById('setup-im-appsecret-label')
    const syncFields = () => {
      const lark = platSel && platSel.value === 'lark'
      if (tokenLabel) tokenLabel.style.display = lark ? 'none' : ''
      if (appIdLabel) appIdLabel.style.display = lark ? '' : 'none'
      if (appSecretLabel) appSecretLabel.style.display = lark ? '' : 'none'
    }
    if (platSel) bindOnce(platSel, 'change', syncFields)
    syncFields()
    imForm.addEventListener('submit', async (e) => {
      e.preventDefault()
      const fd = new FormData(imForm)
      const platform = String(fd.get('platform') || 'telegram')
      const body = { platform }
      if (platform === 'telegram') {
        const token = String(fd.get('token') || '').trim()
        if (!token) {
          status.className = 'login-status error'
          status.textContent = t('setupImNeedToken')
          return
        }
        body.token = token
      } else {
        const appId = String(fd.get('appId') || '').trim()
        const appSecret = String(fd.get('appSecret') || '').trim()
        if (!appId || !appSecret) {
          status.className = 'login-status error'
          status.textContent = t('setupImNeedLark')
          return
        }
        body.appId = appId
        body.appSecret = appSecret
      }
      status.className = 'login-status'
      status.textContent = t('setupImSaving')
      try {
        const r = await fetch('/api/setup/owner-im', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        if (!r.ok) {
          const j = await r.json().catch(() => ({}))
          status.className = 'login-status error'
          status.textContent = j?.error || t('meSetupFailedHttp', r.status)
          return
        }
        const j = await r.json().catch(() => ({}))
        // Honest verdict: the token is saved either way; the difference is
        // whether the bridge is ALREADY answering or needs the next restart.
        status.className = 'login-status ok'
        status.textContent = j?.bridge?.started ? t('setupImSavedLive') : t('setupImSavedRestart')
        setTimeout(() => { window.location.reload() }, 1200)
      } catch (err) {
        status.className = 'login-status error'
        status.textContent = t('meSetupFailedErr', err?.message || err)
      }
    })
  }

  // ---- Anonymous login --------------------------------------------------
  function attachLoginForm() {
    const form = document.getElementById('login-form')
    if (!form) return
    const status = document.getElementById('login-status')
    // Route B P1-M3f — the second-factor field, revealed on a totp challenge.
    const totpLabel = document.getElementById('login-totp-label')
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      status.className = 'login-status'
      status.textContent = t('meLoginLoggingIn')
      const fd = new FormData(form)
      const totpCode = String(fd.get('totpCode') || '').trim()
      const body = JSON.stringify({
        email: String(fd.get('email') || '').trim(),
        password: String(fd.get('password') || ''),
        // Only sent once the challenge field is revealed and filled; the server
        // treats an absent/blank code as "no code" and re-issues the challenge.
        ...(totpCode ? { totpCode } : {}),
      })
      try {
        const r = await fetch('/api/admin/identity/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        })
        if (!r.ok) {
          const j = await r.json().catch(() => ({}))
          // P1-M3f — the password was right; the account has MFA on. Reveal the
          // code field and let the user resubmit the same form WITH the code.
          // This is not an error state, so style it as a neutral prompt.
          if (r.status === 401 && j?.challenge === 'totp') {
            if (totpLabel) totpLabel.hidden = false
            const codeInput = form.querySelector('[name="totpCode"]')
            status.className = 'login-status'
            // If a code was already supplied and still rejected, say so.
            status.textContent = totpCode ? t('meLoginTotpWrong') : t('meLoginTotpNeeded')
            if (codeInput) {
              codeInput.value = ''
              codeInput.focus()
            }
            return
          }
          status.className = 'login-status error'
          status.textContent = j?.error || t('meLoginFailedHttp', r.status)
          return
        }
        status.className = 'login-status ok'
        status.textContent = t('meLoginOk')
        // Reload so the server re-renders with the role meta injected.
        window.location.reload()
      } catch (err) {
        status.className = 'login-status error'
        status.textContent = t('meLoginFailedErr', err?.message || err)
      }
    })
  }

  // Route B P1-M4f/M5f — single sign-on. Ask the host which IdPs it accepts
  // over BOTH protocols (OIDC + SAML); a password-only hub returns [] (or 404
  // when a route isn't wired) and we leave #login-sso hidden. Clicking a button
  // is a top-level navigation to the public /start route, which 302s on to the
  // IdP — no fetch/CORS, the cookie comes back on the /callback (OIDC) or /acs
  // (SAML) redirect.
  async function renderSsoButtons() {
    const wrap = document.getElementById('login-sso')
    const list = document.getElementById('login-sso-buttons')
    if (!wrap || !list) return
    // Surface a failed round-trip the IdP redirect bounced back as ?*_error=.
    const params = new URLSearchParams(window.location.search)
    const ssoError = params.get('oidc_error') || params.get('saml_error')
    if (ssoError) {
      const status = document.getElementById('login-status')
      if (status) {
        status.className = 'login-status error'
        status.textContent = t('meSsoFailed', ssoError)
      }
    }
    list.innerHTML = ''
    // Fetch a provider list and append a button per IdP. `startPath` is the
    // public /start route for that protocol; returns how many were added so the
    // caller can decide whether to reveal the divider.
    const addButtons = async (endpoint, startPath) => {
      let providers = []
      try {
        const r = await fetch(endpoint)
        if (!r.ok) return 0
        const j = await r.json().catch(() => ({}))
        providers = Array.isArray(j?.providers) ? j.providers : []
      } catch {
        return 0 // network hiccup — password login still works, stay quiet.
      }
      let added = 0
      for (const p of providers) {
        if (!p || typeof p.id !== 'string') continue
        const name = (p.label || p.issuer || p.id)
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'login-sso-btn'
        btn.textContent = t('meSsoButton', name)
        btn.addEventListener('click', () => {
          window.location.href = startPath + '?provider=' + encodeURIComponent(p.id)
        })
        list.appendChild(btn)
        added++
      }
      return added
    }
    const counts = await Promise.all([
      addButtons('/api/auth/oidc/providers', '/api/auth/oidc/start'),
      addButtons('/api/auth/saml/providers', '/api/auth/saml/start'),
    ])
    if (counts[0] + counts[1] > 0) wrap.hidden = false
  }

  // ---- Logout (header button + settings button) ------------------------
  async function doLogout() {
    try {
      await fetch('/api/admin/identity/logout', { method: 'POST' })
    } catch { /* best-effort */ }
    // Belt-and-suspenders: also clear the v3 admin cookie if present.
    try {
      await fetch('/api/admin/logout', { method: 'POST' })
    } catch { /* best-effort */ }
    window.location.href = '/'
  }

  function attachLogout() {
    document.getElementById('logout-btn')?.addEventListener('click', doLogout)
    document.getElementById('settings-logout-btn')?.addEventListener('click', doLogout)
  }

  // ---- Tab nav (hash-driven, sole router for the whole console) --------
  //
  // R14b — this orchestrator owns the ONE tab router: it wires the tabbar
  // clicks + the single hashchange listener and drives setActiveTab across
  // BOTH families (admin tabs overview/agents/workflows/tasks/activity/
  // services/users AND the C1-only home/settings). admin.js used to run a
  // second setActiveTab + hashchange of its own — both fired on every
  // change and, since admin.js loads later, it stomped C1 tabs back to
  // overview. Now setActiveTab dispatches `gotong:tabchange` and admin.js
  // just listens for its per-tab side effects. See window.Gotong.gotoTab.
  //
  // SHELL-M4.5 — the tab registry IS the skeleton (fork B2: ALL tabs, not just
  // the member three). app.html no longer carries static tabbar buttons; they
  // are generated from this table, in this order, filtered by role. The `id`
  // list must mirror PANEL_TAB_IDS in personal-butler's panel-schema.ts (the
  // wire contract) — the skeleton-config contract test pins the two rosters
  // against each other, and every id must have a `<section data-tab=…>`.
  //
  // `roles` is the RENDER-HINT baseline (same client-renders/server-enforces
  // rule as the old data-roles markup, which generated buttons still carry).
  // A member's panel config may pick WHICH of these appear and in what order,
  // but only ever within this baseline — the intersection in effectiveTabs()
  // is the anti-privilege-escalation gate B2 demanded: a member config listing
  // 'users' produces no button, loads no bundle, and the server 403s anyway.
  const ALL_ROLES = ['owner', 'admin', 'member', 'viewer']
  const ADMIN_ROLES = ['owner', 'admin']
  const TAB_REGISTRY = [
    { id: 'home', i18n: 'tabHome', roles: ALL_ROLES },
    { id: 'panel', i18n: 'tabPanel', roles: ALL_ROLES },
    { id: 'overview', i18n: 'tabOverview', roles: ADMIN_ROLES },
    { id: 'agents', i18n: 'tabAgents', roles: ADMIN_ROLES },
    { id: 'workflows', i18n: 'tabWorkflows', roles: ADMIN_ROLES },
    { id: 'tasks', i18n: 'tabTasks', roles: ADMIN_ROLES },
    { id: 'activity', i18n: 'tabActivity', roles: ADMIN_ROLES },
    { id: 'services', i18n: 'tabServices', roles: ADMIN_ROLES },
    { id: 'mcp', i18n: 'tabMcp', roles: ADMIN_ROLES },
    { id: 'reallife', i18n: 'tabReallife', roles: ADMIN_ROLES },
    { id: 'users', i18n: 'tabUsers', roles: ['owner'] },
    { id: 'quotas', i18n: 'tabQuotas', roles: ['owner'] },
    { id: 'usage', i18n: 'tabUsage', roles: ['owner'] },
    { id: 'reputation', i18n: 'tabReputation', roles: ['owner'] },
    { id: 'federation', i18n: 'tabFederation', roles: ['owner'] },
    { id: 'oidc', i18n: 'tabOidc', roles: ['owner'] },
    { id: 'saml', i18n: 'tabSaml', roles: ['owner'] },
    { id: 'settings', i18n: 'tabSettings', roles: ALL_ROLES },
  ]
  // Reserved floor — config may reorder these, never remove them (mirrors
  // PANEL_RESERVED_TABS in the schema): home carries the approvals inbox,
  // panel carries the member's own undo/shape escape hatch, settings carries
  // language/password/logout. applyTabConfig appends any missing one.
  const RESERVED_TABS = ['home', 'panel', 'settings']
  // The two router families, derived from the ONE registry (R14b kept these
  // as the router's validity sets; quotas/reputation/mcp/usage/federation
  // history in git — the registry supersedes the hand-kept lists).
  const C1_TABS = new Set(TAB_REGISTRY.filter((e) => e.roles.includes('member')).map((e) => e.id))
  const ADMIN_TABS = new Set(TAB_REGISTRY.filter((e) => !e.roles.includes('member')).map((e) => e.id))

  // The member's configured skeleton: an ordered array of tab ids, or null =
  // no config = the role-default skeleton (byte-identical pre-M4.5). Set only
  // by resolveTabConfig() before the shell wires up.
  let configTabs = null

  // The skeleton reader's own schema understanding. Must stay in lockstep with
  // PANEL_SCHEMA_VERSION in personal-butler's panel-schema.ts (the contract
  // test pins this text). SHELL-M3 discipline, skeleton edition: we render
  // configs at OUR version or older; a NEWER schema may have changed what
  // `tabs` means, so we ignore it and fall back to the role-default skeleton —
  // which only ever SHOWS MORE within the role, never less, so the safe
  // fallback is also the harmless one.
  const SKELETON_SCHEMA_VERSION = 1

  // Boot-time skeleton resolve. Bounded + fail-soft: offline / timeout /
  // non-2xx / newer schema / malformed tabs all leave configTabs null (role
  // default). Runs BEFORE wireTabs + loadAdminBundles on purpose — the tabbar
  // is generated from the answer and the bundle set is chosen from it, so
  // resolving first means no flash of the wrong skeleton and no bundle is
  // fetched only to have its tab vanish (a script tag can't be un-injected).
  async function resolveTabConfig() {
    try {
      const ctl = typeof AbortController === 'function' ? new AbortController() : null
      const timer = ctl ? setTimeout(() => ctl.abort(), 4000) : null
      const r = await fetch('/api/me/panel', ctl ? { signal: ctl.signal } : undefined)
      if (timer) clearTimeout(timer)
      if (!r.ok) return
      const j = await r.json().catch(() => null)
      if (!j || typeof j.schemaVersion !== 'number') return
      if (j.schemaVersion > SKELETON_SCHEMA_VERSION) return
      const tabs = j.config && typeof j.config === 'object' ? j.config.tabs : undefined
      if (Array.isArray(tabs) && tabs.length > 0 && tabs.every((x) => typeof x === 'string')) {
        configTabs = tabs
      }
    } catch (_) {
      /* fail-soft → role-default skeleton */
    }
  }

  /** Registry entries the CURRENT role may ever see, in registry order. */
  function roleAllowedTabs() {
    if (!SIGNED_IN) return []
    return TAB_REGISTRY.filter((e) => e.roles.includes(role)).map((e) => e.id)
  }

  /**
   * The ordered effective tab list: config order ∩ role baseline, reserved
   * floor appended. This is the ONLY place config and role meet — narrowing
   * composes by intersection, so config can never widen past the role.
   */
  function effectiveTabs() {
    const allowed = roleAllowedTabs()
    if (!configTabs) return allowed
    const allowedSet = new Set(allowed)
    const out = []
    for (const id of configTabs) {
      if (allowedSet.has(id) && !out.includes(id)) out.push(id)
    }
    for (const id of RESERVED_TABS) {
      if (allowedSet.has(id) && !out.includes(id)) out.push(id)
    }
    return out
  }

  /** Config filter for the router: absent config allows everything. */
  function configAllows(name) {
    return !configTabs || effectiveTabs().includes(name)
  }

  // ⑤-M1 — Simple mode (progressive disclosure). A per-device, user-controlled
  // toggle (localStorage) that trims the admin shell to a curated tab subset so
  // a first-time / casual operator isn't met with federation / SSO / quotas on
  // day one. Orthogonal to role AND to personal/team mode: it only narrows which
  // admin tabs the router activates + which sections render. It grants/removes
  // NO capability — the server still enforces every route. core / identity /
  // host routes are untouched; this lives entirely in the SPA.
  const SIMPLE_MODE_KEY = 'gotong_simple_mode'
  const SIMPLE_ADMIN_TABS = new Set(['overview', 'agents', 'workflows', 'tasks', 'usage'])
  function isSimpleMode() {
    try { return localStorage.getItem(SIMPLE_MODE_KEY) === '1' } catch (_) { return false }
  }
  // The admin tab set the router honors right now. In simple mode the advanced
  // tabs are treated as invalid, so currentTabFromHash / setActiveTab fall back
  // to overview — a stale #federation hash can't strand you on a hidden section.
  function effectiveAdminTabs() {
    return isSimpleMode() ? SIMPLE_ADMIN_TABS : ADMIN_TABS
  }

  function defaultTabForRole() {
    if (ADMIN_OR_OWNER) return 'overview'
    return 'home'
  }

  // Is `name` activatable right now? Role family (admin/C1) ∩ simple mode ∩
  // config — the config filter composes by AND, so it can only ever narrow.
  function tabUsable(name) {
    const validAdminTab = ADMIN_OR_OWNER && effectiveAdminTabs().has(name)
    const validC1Tab = C1_TABS.has(name)
    return (validAdminTab || validC1Tab) && configAllows(name)
  }

  // SHELL-M4.5 首屏纳入配置 — with a config the FIRST usable entry is the
  // landing screen; without one this is exactly the pre-M4.5 role default.
  // The reserved floor guarantees 'home' stays usable, so the final fallback
  // can never itself be config-excluded.
  function defaultTab() {
    if (configTabs) {
      const first = effectiveTabs().find(tabUsable)
      if (first) return first
    }
    const roleDefault = defaultTabForRole()
    return tabUsable(roleDefault) ? roleDefault : 'home'
  }

  // Single-source-of-truth tab switcher. Toggles `.tab-hidden` on every
  // `<section data-tab=…>` and `.active` on each tabbar button. Matches
  // admin.js's setActiveTab contract exactly (we coexist in the same DOM).
  function setActiveTab(name) {
    if (!tabUsable(name)) {
      name = defaultTab()
    }
    $$('section[data-tab]').forEach((sec) => {
      const matches = (sec.dataset.tab || '') === name
      sec.classList.toggle('tab-hidden', !matches)
    })
    $$('.tabbar-btn').forEach((btn) => {
      btn.classList.toggle('active', (btn.dataset.tab || '') === name)
    })
    document.body.dataset.activeTab = name
    // Notify subscribers (admin.js) of the resolved tab so they can run
    // per-tab side effects (e.g. refresh growth reports on 'workflows')
    // without owning a competing router.
    window.dispatchEvent(new CustomEvent('gotong:tabchange', { detail: { name } }))
  }

  function currentTabFromHash() {
    const h = (window.location.hash || '').slice(1)
    if (tabUsable(h)) return h
    return defaultTab()
  }

  // Programmatic navigation. Mirrors a tabbar click: set the hash
  // (→ hashchange → setActiveTab) unless we're already there, in which
  // case switch directly. Exposed on window.Gotong so admin.js can do
  // cross-tab jumps (e.g. click a task_result row → open the Tasks tab).
  function gotoTab(name) {
    if (window.location.hash !== `#${name}`) {
      window.location.hash = name
    } else {
      setActiveTab(name)
    }
  }

  // ⑤-M1 — tag every advanced (non-simple) admin tab button + its section once
  // so the `body[data-simple-mode]` CSS rule can hide them declaratively.
  // Idempotent. The router guard in effectiveAdminTabs() is the primary defense
  // (a hidden tab can't be *activated*); the class + CSS is belt-and-suspenders
  // that also removes the buttons from the tabbar (setActiveTab never hides
  // buttons, only toggles `.active`).
  function markAdvancedTabs() {
    const advanced = (name) => ADMIN_TABS.has(name) && !SIMPLE_ADMIN_TABS.has(name)
    $$('.tabbar-btn').forEach((btn) => {
      if (advanced(btn.dataset.tab || '')) btn.classList.add('adv-only')
    })
    $$('section[data-tab]').forEach((sec) => {
      if (advanced(sec.dataset.tab || '')) sec.classList.add('adv-only')
    })
  }

  // Reflect the stored preference onto <body> + the settings checkbox. If the
  // currently-active tab just became hidden (live toggle while sitting on an
  // advanced tab), retreat to overview.
  function applySimpleMode() {
    const on = isSimpleMode()
    if (on) document.body.dataset.simpleMode = '1'
    else delete document.body.dataset.simpleMode
    const box = $('#settings-simple-mode')
    if (box) box.checked = on
    if (on && ADMIN_OR_OWNER && !effectiveAdminTabs().has(document.body.dataset.activeTab || '')) {
      // SHELL-M4.5 — retreat target must itself be usable: with a config that
      // excludes overview, defaultTab() lands on the config's first usable
      // entry instead (pre-M4.5 this was always 'overview').
      gotoTab(defaultTab())
    }
  }

  // Wire the settings toggle. Flipping it writes localStorage then re-applies —
  // applySimpleMode handles the body class, checkbox sync, and active-tab
  // retreat; markAdvancedTabs already tagged the elements at boot.
  function wireSimpleMode() {
    const box = $('#settings-simple-mode')
    if (!box) return
    box.checked = isSimpleMode()
    box.addEventListener('change', () => {
      try { localStorage.setItem(SIMPLE_MODE_KEY, box.checked ? '1' : '0') } catch (_) {}
      applySimpleMode()
    })
  }

  // SHELL-M4.5 — generate the tabbar from the effective skeleton. app.html
  // ships an EMPTY <nav>: a static button there would bypass both the role
  // filter and the config, so the skeleton contract test asserts the markup
  // carries none. Generated buttons keep the exact shape the old static ones
  // had (type/class/data-tab/data-roles/data-i18n) — CSS, simple-mode tagging,
  // and app-core's [data-i18n] language walker all keep working unchanged.
  function renderTabbar() {
    const nav = document.getElementById('admin-tabbar')
    if (!nav) return
    nav.textContent = ''
    const byId = new Map(TAB_REGISTRY.map((e) => [e.id, e]))
    for (const id of effectiveTabs()) {
      const entry = byId.get(id)
      if (!entry) continue
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'tabbar-btn'
      btn.dataset.tab = entry.id
      btn.dataset.roles = entry.roles.join(',')
      btn.setAttribute('data-i18n', entry.i18n)
      // Self-translate at creation: app-core's initial applyStaticI18n walk
      // already ran; the next setLang re-walk picks these up via data-i18n.
      btn.textContent = t(entry.i18n)
      nav.appendChild(btn)
    }
  }

  function wireTabs() {
    // Generate the buttons FIRST — markAdvancedTabs tags .tabbar-btn elements,
    // so they must exist before it runs. resolveTabConfig has already settled
    // by the time boot calls us, so this is the one and only render.
    renderTabbar()
    // ⑤-M1 — tag advanced tabs + reflect the stored simple-mode pref onto
    // <body> BEFORE the first resolve, so currentTabFromHash already rejects a
    // stale #federation hash and lands on overview.
    markAdvancedTabs()
    wireSimpleMode()
    if (isSimpleMode()) document.body.dataset.simpleMode = '1'
    // Clicks are DELEGATED on the nav (not bound per-button) so the wiring is
    // independent of when/what renderTabbar generated.
    document.getElementById('admin-tabbar')?.addEventListener('click', (ev) => {
      const btn = ev.target instanceof Element ? ev.target.closest('.tabbar-btn') : null
      const name = btn?.dataset.tab
      if (name) gotoTab(name)
    })
    window.addEventListener('hashchange', () => setActiveTab(currentTabFromHash()))
    setActiveTab(currentTabFromHash())
  }

  // Publish gotoTab for admin.js (lazy-loaded later in boot). app-core.js
  // already created window.Gotong by the time this IIFE evaluates — line ~37
  // destructures from it, so it's guaranteed present here. We expose only
  // gotoTab (not setActiveTab): callers must go through the hash so the URL
  // stays in sync — a bare setActiveTab would diverge body state from #hash.
  window.Gotong.gotoTab = gotoTab

  // ---- Home tab — port of /me functionality (whoami / dispatch / reports)
  //
  // Mirrors me.js conceptually but uses the C1 DOM ids and reuses the
  // /api/me/* routes verbatim — the server-side caseId=userId scoping
  // is non-negotiable and stays in me-routes.ts unchanged.

  async function renderHome() {
    if (!SIGNED_IN) return
    await renderWhoami()
    await loadMyWorkflows()
    await loadMyRuns()
    await loadMyInbox()
    await loadMyReports()
    await loadMyAgents()
    await loadMyOwnAgents()
    await loadMyCredentials()
    await loadButlerMemory()
    await loadMyImBindings()
    await refreshPushCard()
    await loadMyDevices()
    await loadMeExchange()
    // WX-M3b — IM binding card: mint a 6-digit /bind code + manage bindings.
    bindOnce(document.getElementById('me-im-bind-btn'), 'click', mintImBindingCode)
    bindOnce(document.getElementById('me-im-bindings'), 'click', onImBindingsClick)
    // SHELL-M1 — phone app pairing: mint a QR + revoke a paired device.
    bindOnce(document.getElementById('me-device-btn'), 'click', mintPairingCode)
    bindOnce(document.getElementById('me-devices'), 'click', onDevicesClick)
    // EXCH-M1 — deliverable-envelope import: preview on pick, confirmed import.
    bindOnce(document.getElementById('me-exchange-file'), 'change', onExchangeFilePicked)
    bindOnce(document.getElementById('me-exchange-original'), 'change', () => onExchangeFilePicked({ target: document.getElementById('me-exchange-file') }))
    bindOnce(document.getElementById('me-exchange-import-btn'), 'click', submitExchangeImport)
    // PUSH-M3 — browser notification card (Web Push subscribe/unsubscribe).
    bindOnce(document.getElementById('me-push-btn'), 'click', onPushToggle)
    bindOnce(document.getElementById('me-dispatch-btn'), 'click', submitDispatch)
    // SW-M7 — the hub steward ("管家"): one chat box drives plan → preview →
    // apply. The send button asks for a proposal; clicks inside the output area
    // (apply / submit-for-approval / go-to-inbox) are delegated since the cards
    // are re-rendered, but #me-steward-output is stable.
    bindOnce(document.getElementById('me-steward-send'), 'click', submitStewardPlan)
    bindOnce(document.getElementById('me-steward-output'), 'click', onStewardOutputClick)
    // ease-of-use ⑨-M1 (B1) — starter-prompt chips fill the steward box.
    bindOnce(document.getElementById('me-steward-suggest'), 'click', onStewardSuggestClick)
    // WFEDIT-M4 — open the NL editor for the currently-selected workflow.
    bindOnce(document.getElementById('me-wf-edit-load-btn'), 'click', loadWorkflowEditor)
    // ARCH-M7 — workflow architect: explain the selected workflow / author a
    // brand-new one. The depth groups (一句话/简要/详细) are wired once; both
    // submit buttons stream their result (graph + narration) into their body.
    bindOnce(document.getElementById('me-wf-explain-btn'), 'click', submitWorkflowExplain)
    bindOnce(document.getElementById('me-wf-create-btn'), 'click', submitWorkflowCreate)
    bindDepthGroup('me-wf-explain-depth', (d) => { explainDepth = d })
    bindDepthGroup('me-wf-create-depth', (d) => { createDepth = d })
    bindOnce(document.getElementById('me-refresh-reports-btn'), 'click', loadMyReports)
    bindOnce(document.getElementById('me-runs-refresh-btn'), 'click', loadMyRuns)
    // ease-of-use ❶-M2 — delegated「去补 key」on a failed run row. #me-runs-tbody
    // is stable (only its innerHTML is rebuilt), so one binding survives refreshes.
    bindOnce(document.getElementById('me-runs-tbody'), 'click', onRunsClick)
    bindOnce(document.getElementById('me-agents-refresh-btn'), 'click', loadMyAgents)
    bindOnce(document.getElementById('me-inbox-refresh-btn'), 'click', loadMyInbox)
    // Delegated: the list is re-rendered, but #me-inbox-list is stable.
    bindOnce(document.getElementById('me-inbox-list'), 'click', onInboxClick)
    // v5 A-M2 — my own agents: form submit + cancel + delegated edit/delete.
    bindOnce(document.getElementById('me-own-agent-form'), 'submit', submitOwnAgent)
    bindOnce(document.getElementById('me-own-cancel'), 'click', resetOwnForm)
    bindOnce(document.getElementById('me-own-agents-list'), 'click', onOwnAgentsClick)
    // v5 A-M3 — my API keys (BYO): create form + delegated delete.
    bindOnce(document.getElementById('me-cred-form'), 'submit', submitCredential)
    // ease-of-use ①TC-ME — test the typed BYO key before saving it.
    bindOnce(document.getElementById('me-cred-test'), 'click', submitTestCredential)
    bindOnce(document.getElementById('me-cred-list'), 'click', onCredListClick)
    // Personal Butler M6c — privacy view: refresh / export / forget-all +
    // delegated per-entry forget on both stable list containers.
    bindOnce(document.getElementById('me-butler-mem-refresh'), 'click', loadButlerMemory)
    bindOnce(document.getElementById('me-butler-mem-export'), 'click', exportButlerMemory)
    bindOnce(document.getElementById('me-butler-mem-forget-all'), 'click', forgetAllButlerMemory)
    bindOnce(document.getElementById('me-butler-mem-profile'), 'click', onButlerMemListClick)
    bindOnce(document.getElementById('me-butler-mem-recent'), 'click', onButlerMemListClick)
  }

  async function renderWhoami() {
    const info = document.getElementById('me-info')
    if (!info) return
    try {
      const r = await fetch('/api/admin/identity/me')
      if (!r.ok) { info.textContent = t('meLoadFailed'); return }
      const j = await r.json()
      const u = j?.user || j
      info.innerHTML = `
        <strong>${escape(u.displayName || u.email || u.id || '')}</strong>
        · ${escape(u.email || '')}
        · ${t('meRoleWord')} <code>${escape(u.role || role)}</code>
        ${u.id ? `· userId <code>${escape(u.id)}</code>` : ''}
      `
    } catch (err) {
      info.textContent = t('meLoadFailedErr', err?.message || err)
    }
  }

  // --- IM binding (WX-M3b) --------------------------------------------------
  // The /me face of GO-LIVE §六: mint a 6-digit code, DM the bot
  // `/bind <code>`, and the platform identity maps to this member. The
  // backend trio (/api/me/im, POST binding-code, DELETE bindings/:p/:id)
  // predates this card; everything here is a plain projection of it.

  async function loadMyImBindings() {
    const box = document.getElementById('me-im-bindings')
    if (!box) return
    try {
      const r = await fetch('/api/me/im')
      const j = await r.json().catch(() => null)
      if (!r.ok) { box.textContent = t('meLoadFailedHttp', r.status); return }
      const rows = Array.isArray(j?.bindings) ? j.bindings : []
      if (rows.length === 0) { box.textContent = t('meImBindNone'); return }
      box.innerHTML = `${t('meImBindListTitle')} ` + rows.map((b) => {
        const platform = escape(String(b.platform || ''))
        const pid = escape(String(b.platformUserId || ''))
        return `<code>${platform}</code> ${pid} <button type="button" class="me-secondary-btn" data-unbind-platform="${platform}" data-unbind-pid="${pid}">${t('meImBindUnbind')}</button>`
      }).join(' · ')
    } catch (err) {
      box.textContent = t('meLoadFailedErr', err?.message || err)
    }
  }

  async function mintImBindingCode() {
    const out = document.getElementById('me-im-bind-out')
    if (out) out.textContent = t('meImBindMinting')
    try {
      const r = await fetch('/api/me/im/binding-code', { method: 'POST' })
      const j = await r.json().catch(() => null)
      if (!r.ok || !j?.ok) {
        if (out) out.textContent = t('meImBindFailed', j?.error || `HTTP ${r.status}`)
        return
      }
      const mins = Math.max(1, Math.round((new Date(j.expiresAt).getTime() - Date.now()) / 60000))
      if (out) out.innerHTML =
        `<strong style="font-size:1.5em;letter-spacing:.2em"><code>${escape(String(j.code))}</code></strong> — ${t('meImBindCodeMsg', mins)}`
    } catch (err) {
      if (out) out.textContent = t('meImBindFailed', err?.message || err)
    }
  }

  async function onImBindingsClick(ev) {
    const btn = ev.target.closest('button[data-unbind-platform]')
    if (!btn) return
    try {
      const r = await fetch(
        `/api/me/im/bindings/${encodeURIComponent(btn.dataset.unbindPlatform)}/${encodeURIComponent(btn.dataset.unbindPid)}`,
        { method: 'DELETE' },
      )
      if (!r.ok) {
        const j = await r.json().catch(() => null)
        const out = document.getElementById('me-im-bind-out')
        if (out) out.textContent = t('meImBindUnbindFailed', j?.error || `HTTP ${r.status}`)
        return
      }
      await loadMyImBindings()
    } catch (err) {
      const out = document.getElementById('me-im-bind-out')
      if (out) out.textContent = t('meImBindUnbindFailed', err?.message || err)
    }
  }

  // --- Browser notifications (PUSH-M3) --------------------------------------
  // The /me face of the Web Push fallback leg: subscribe this browser so 阿同
  // can reach members who never bound an IM. The card shows only when BOTH
  // the browser supports Push (iOS Safari: only inside an installed PWA — the
  // feature check below covers that naturally) AND the hub opted in
  // (GET /api/me/push → available). The tap itself is low-info by server-side
  // construction; nothing here ever puts message content into a notification.

  function pushSupported() {
    return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
  }

  // applicationServerKey: base64url string → Uint8Array (subscribe() wants bytes).
  function pushKeyToBytes(b64url) {
    const pad = '='.repeat((4 - (b64url.length % 4)) % 4)
    const raw = atob((b64url + pad).replace(/-/g, '+').replace(/_/g, '/'))
    const bytes = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
    return bytes
  }

  // --- Phone app pairing (SHELL-M1) -----------------------------------------
  // One scan carries both halves — WHICH hub, and a one-shot code — because
  // the alternative is asking someone to type a hostname on a phone keyboard.
  // Built with DOM APIs rather than innerHTML: this card renders a data-URI
  // image right beside a live credential, and a template string is the wrong
  // place to be careful.

  // The last minted code, kept so a language switch can REPAINT it rather than
  // mint again — minting rotates the previous code out, so re-running the
  // request to get fresh copy would invalidate the code the member is at that
  // moment typing into their phone.
  let __pairing = null

  async function loadMyDevices() {
    const card = document.getElementById('me-device-card')
    const box = document.getElementById('me-devices')
    if (!card || !box) return
    try {
      const r = await fetch('/api/me/devices')
      const j = await r.json().catch(() => null)
      // available:false is a host without the surface wired — hide the card
      // rather than offer a button whose only possible answer is 503.
      if (!r.ok || !j?.available) { card.hidden = true; return }
      card.hidden = false
      renderDeviceRows(box, Array.isArray(j.devices) ? j.devices : [])
      // renderHome re-runs on the language toggle (REL-7), which is what gets
      // the displayed code back into the member's language.
      const out = document.getElementById('me-device-out')
      if (out && __pairing) renderPairingCode(out, __pairing)
    } catch {
      card.hidden = true
    }
  }

  function renderDeviceRows(box, rows) {
    box.textContent = ''
    if (rows.length === 0) { box.textContent = t('meDeviceNone'); return }
    const head = document.createElement('div')
    head.textContent = t('meDeviceListTitle')
    box.appendChild(head)
    for (const d of rows) {
      const row = document.createElement('div')
      const name = document.createElement('strong')
      name.textContent = String(d.label || '')
      row.appendChild(name)
      const meta = document.createElement('span')
      // Three states, all honest: a long-lived key an owner issued (no expiry
      // — it is listed here because it can act as you, and this is the one
      // place you can cut it), a live device, and an expired one. Expired rows
      // stay visible so "why did the app stop working" has a visible answer.
      const exp = typeof d.expiresAt === 'number' ? d.expiresAt : null
      meta.textContent =
        exp === null
          ? ' · ' + t('meDeviceNoExpiry')
          : exp < Date.now()
            ? ' · ' + t('meDeviceExpired')
            : ' · ' + t('meDeviceUntil', new Date(exp).toLocaleDateString())
      row.appendChild(meta)
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'me-secondary-btn'
      btn.dataset.deviceRevoke = String(d.credentialId || '')
      btn.textContent = t('meDeviceRevoke')
      row.appendChild(document.createTextNode(' '))
      row.appendChild(btn)
      box.appendChild(row)
    }
  }

  async function mintPairingCode() {
    const out = document.getElementById('me-device-out')
    // Dropped before the request, not after: the old code is rotated out
    // server-side either way, so a failed mint must not leave a dead code on
    // screen for the member to keep typing.
    __pairing = null
    if (out) out.textContent = t('meDeviceMinting')
    try {
      const r = await fetch('/api/me/devices/pairing-code', { method: 'POST' })
      const j = await r.json().catch(() => null)
      if (!r.ok || !j?.ok) {
        if (out) out.textContent = t('meDeviceMintFailed', j?.error || `HTTP ${r.status}`)
        return
      }
      __pairing = j
      if (out) renderPairingCode(out, j)
    } catch (err) {
      if (out) out.textContent = t('meDeviceMintFailed', err?.message || err)
    }
  }

  function renderPairingCode(out, j) {
    out.textContent = ''
    if (j.qrDataUri) {
      const img = document.createElement('img')
      img.src = String(j.qrDataUri)
      img.alt = t('meDeviceQrAlt')
      img.width = 220
      img.height = 220
      img.style.imageRendering = 'pixelated'
      out.appendChild(img)
    }
    // The grouped code is not a fallback for a failed QR — it is the path for
    // a phone that can't scan at all, so it is always shown, never hidden
    // behind "having trouble?".
    const typed = document.createElement('div')
    const code = document.createElement('strong')
    code.style.fontSize = '1.3em'
    code.style.letterSpacing = '.15em'
    code.textContent = String(j.display || j.code || '')
    typed.appendChild(code)
    out.appendChild(typed)
    const left = Number(j.expiresAt) - Date.now()
    const note = document.createElement('div')
    note.className = 'me-meta'
    // A repaint can happen long after the mint (language toggle, revoke), so
    // the note must be able to say the code is dead rather than round its way
    // up to a reassuring "valid 1 min".
    note.textContent = left > 0 ? t('meDeviceCodeMsg', Math.max(1, Math.round(left / 60000))) : t('meDeviceExpired')
    out.appendChild(note)
  }

  async function onDevicesClick(ev) {
    const btn = ev.target.closest('button[data-device-revoke]')
    if (!btn) return
    const out = document.getElementById('me-device-out')
    try {
      const r = await fetch(`/api/me/devices/${encodeURIComponent(btn.dataset.deviceRevoke)}`, {
        method: 'DELETE',
      })
      if (!r.ok) {
        const j = await r.json().catch(() => null)
        // The failure shares the box with the minted code, so the code has to
        // give way — otherwise loadMyDevices' repaint would wipe the error.
        __pairing = null
        if (out) out.textContent = t('meDeviceRevokeFailed', j?.error || `HTTP ${r.status}`)
        return
      }
      await loadMyDevices()
    } catch (err) {
      __pairing = null
      if (out) out.textContent = t('meDeviceRevokeFailed', err?.message || err)
    }
  }

  // ── EXCH-M1 — deliverable-envelope import (gotong.envelope/v1) ──
  // A friend's local agent wrote the file; a human relayed it over IM; this
  // card is the confirm gate. State survives renderHome re-runs (language
  // toggle) so a parsed preview / running import REPAINTS in the new language
  // without re-posting the file.
  let __exchange = null // { raw, view } after a preview
  let __exchangeImport = null // { id, view } after a confirmed import
  let __exchangePreviewEpoch = 0

  async function loadMeExchange() {
    const card = document.getElementById('me-exchange-card')
    if (!card) return
    try {
      const r = await fetch('/api/me/exchange')
      const j = await r.json().catch(() => null)
      // available:false is a host without the surface wired — hide the card
      // rather than offer a picker whose only possible answer is 503.
      if (!r.ok || !j?.available) { card.hidden = true; return }
      card.hidden = false
      if (__exchange) renderExchangePreview(__exchange)
      if (__exchangeImport) renderExchangeResult(__exchangeImport.view, __exchangeImport.id)
    } catch {
      card.hidden = true
    }
  }

  async function onExchangeFilePicked(ev) {
    const epoch = ++__exchangePreviewEpoch
    const file = ev.target?.files?.[0]
    const status = document.getElementById('me-exchange-status')
    __exchange = null
    __exchangeImport = null
    const preview = document.getElementById('me-exchange-preview')
    if (preview) preview.textContent = ''
    const targets = document.getElementById('me-exchange-targets')
    if (targets) targets.hidden = true
    const resultBox = document.getElementById('me-exchange-result')
    if (resultBox) resultBox.textContent = ''
    if (!file) { if (status) status.textContent = ''; return }
    if (status) status.textContent = t('meExchangePreviewing')
    let raw, requestRaw
    try {
      const original = document.getElementById('me-exchange-original')?.files?.[0]
      if (file.size > 262144 || (original && original.size > 262144)) throw new Error('File exceeds 256 KiB')
      raw = await file.text()
      if (original) requestRaw = await original.text()
    } catch {
      if (epoch !== __exchangePreviewEpoch) return
      if (status) status.textContent = t('meExchangeReadFailed')
      return
    }
    if (epoch !== __exchangePreviewEpoch) return
    try {
      const r = await fetch('/api/me/exchange/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ raw, ...(requestRaw === undefined ? {} : { requestRaw }) }),
      })
      const j = await r.json().catch(() => null)
      if (epoch !== __exchangePreviewEpoch) return
      if (!r.ok || !j) {
        if (status) status.textContent = t('meExchangeFailed', j?.error || `HTTP ${r.status}`)
        return
      }
      if (status) status.textContent = ''
      __exchange = { raw, view: j }
      renderExchangePreview(__exchange)
    } catch (err) {
      if (epoch !== __exchangePreviewEpoch) return
      if (status) status.textContent = t('meExchangeFailed', err?.message || err)
    }
  }

  function renderExchangePreview(st) {
    const box = document.getElementById('me-exchange-preview')
    const targetsWrap = document.getElementById('me-exchange-targets')
    const select = document.getElementById('me-exchange-target-select')
    if (!box || !targetsWrap || !select) return
    box.textContent = ''
    targetsWrap.hidden = true
    select.textContent = ''
    const v = st.view
    if (!v.valid) {
      const head = document.createElement('div')
      head.textContent = t('meExchangeInvalid')
      box.appendChild(head)
      for (const e of Array.isArray(v.errors) ? v.errors : []) {
        const row = document.createElement('div')
        row.textContent = '· ' + String(e)
        box.appendChild(row)
      }
      return
    }
    const s = v.summary || {}
    const lines = [
      [t('meExchangeFrom'), String(s.fromName || '') + (s.fromHub ? ` @ ${s.fromHub}` : '')],
      [t('meExchangeTitleLabel'), String(s.title || '')],
    ]
    if (s.capability) lines.push([t('meExchangeCapability'), String(s.capability)])
    for (const [k, val] of lines) {
      const row = document.createElement('div')
      const strong = document.createElement('strong')
      strong.textContent = k + ': '
      row.appendChild(strong)
      row.appendChild(document.createTextNode(val))
      box.appendChild(row)
    }
    // Signature verdict — INTEGRITY only, never sender identity. The honest
    // anchor for "who is this from" stays the chat the file arrived in.
    const sig = document.createElement('div')
    const sv = v.signature || { state: 'unsigned' }
    sig.textContent =
      sv.state === 'valid' ? t('meExchangeSigValid')
        : sv.state === 'invalid' ? t('meExchangeSigInvalid', sv.reason || '')
          : t('meExchangeSigUnsigned')
    box.appendChild(sig)
    if (v.evidence) {
      const row = document.createElement('div')
      const e = v.evidence
      row.textContent = t('meExchangeEvidence', e.passed, e.failed, e.untested) + ' · ' +
        t(e.consistent ? 'meExchangeEvidenceConsistent' : 'meExchangeEvidenceInconsistent') + ' · ' +
        t(e.requestMatch === 'matched' ? 'meExchangeRequestMatched' : e.requestMatch === 'mismatch' ? 'meExchangeRequestMismatch' : 'meExchangeRequestMissing')
      box.appendChild(row)
    }
    if (v.replay?.imported) {
      // Already imported — no second import offer (the archive is the truth).
      const row = document.createElement('div')
      row.textContent = v.replay.mine
        ? t('meExchangeReplayMine', v.replay.status || '?')
        : t('meExchangeReplayTheirs')
      box.appendChild(row)
      return
    }
    if (!v.dispatchable) {
      const row = document.createElement('div')
      row.textContent = t('meExchangeIsResult')
      box.appendChild(row)
      return
    }
    const targets = Array.isArray(v.targets) ? v.targets : []
    if (targets.length === 0) {
      const row = document.createElement('div')
      row.textContent = t('meExchangeNoTargets')
      box.appendChild(row)
      return
    }
    for (const w of targets) {
      const opt = document.createElement('option')
      opt.value = String(w.workflowId)
      opt.textContent = `${w.label} (${w.workflowId})`
      select.appendChild(opt)
    }
    targetsWrap.hidden = false
  }

  async function submitExchangeImport() {
    const status = document.getElementById('me-exchange-status')
    const select = document.getElementById('me-exchange-target-select')
    if (!__exchange || !select?.value) return
    if (status) status.textContent = t('meExchangeImporting')
    try {
      const r = await fetch('/api/me/exchange/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ raw: __exchange.raw, workflowId: select.value }),
      })
      const j = await r.json().catch(() => null)
      if (!r.ok || !j?.ok) {
        if (status) status.textContent = t('meExchangeFailed', j?.error || `HTTP ${r.status}`)
        return
      }
      if (status) status.textContent = ''
      const targetsWrap = document.getElementById('me-exchange-targets')
      if (targetsWrap) targetsWrap.hidden = true
      __exchangeImport = { id: j.id, view: { status: 'running' } }
      renderExchangeResult(__exchangeImport.view, j.id)
      pollExchangeResult(j.id, 10)
    } catch (err) {
      if (status) status.textContent = t('meExchangeFailed', err?.message || err)
    }
  }

  async function refreshExchangeResult(id) {
    try {
      const r = await fetch(`/api/me/exchange/${encodeURIComponent(id)}/result`)
      const j = await r.json().catch(() => null)
      if (!r.ok || !j) return null
      __exchangeImport = { id, view: j }
      renderExchangeResult(j, id)
      return j
    } catch {
      return null
    }
  }

  function pollExchangeResult(id, tries) {
    // Short capped poll — a golden run settles in seconds. Suspended means a
    // HUMAN step (hours, maybe); stop there and let the refresh button carry
    // it rather than hammer the hub all afternoon.
    if (tries <= 0) return
    setTimeout(async () => {
      const j = await refreshExchangeResult(id)
      if (!j || j.status === 'running') pollExchangeResult(id, tries - 1)
    }, 3000)
  }

  function renderExchangeResult(view, id) {
    const box = document.getElementById('me-exchange-result')
    if (!box) return
    box.textContent = ''
    const line = document.createElement('div')
    if (view.status === 'done') {
      line.textContent = t('meExchangeDone')
      box.appendChild(line)
      const a = document.createElement('a')
      // The download is the EXACT archived signed bytes — what the member
      // forwards back over IM. Re-rendering must never re-serialize it.
      a.href = `/api/me/exchange/${encodeURIComponent(id)}/result?download=1`
      a.textContent = t('meExchangeDownload')
      a.setAttribute('download', '')
      box.appendChild(a)
      return
    }
    line.textContent =
      view.status === 'suspended' ? t('meExchangeSuspended', view.note || '') : t('meExchangeRunning')
    box.appendChild(line)
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'me-secondary-btn'
    btn.textContent = t('meExchangeRefresh')
    btn.addEventListener('click', () => refreshExchangeResult(id))
    box.appendChild(btn)
  }

  let __pushState = null // { publicKey, count, subscribed } after refreshPushCard

  async function refreshPushCard() {
    const card = document.getElementById('me-push-card')
    if (!card) return
    if (!pushSupported()) { card.hidden = true; return }
    try {
      const r = await fetch('/api/me/push')
      const j = await r.json().catch(() => null)
      if (!r.ok || !j?.available) { card.hidden = true; return }
      const reg = await navigator.serviceWorker.ready
      const sub = await reg.pushManager.getSubscription()
      __pushState = { publicKey: j.publicKey, count: j.count | 0, subscribed: !!sub }
      card.hidden = false
      renderPushCard()
    } catch (_) {
      card.hidden = true
    }
  }

  function renderPushCard() {
    const btn = document.getElementById('me-push-btn')
    const out = document.getElementById('me-push-out')
    if (!btn || !__pushState) return
    btn.textContent = __pushState.subscribed ? t('mePushDisable') : t('mePushEnable')
    if (out) {
      out.textContent = __pushState.subscribed
        ? t('mePushOn', __pushState.count)
        : (Notification.permission === 'denied' ? t('mePushDenied') : '')
    }
  }

  async function onPushToggle() {
    const out = document.getElementById('me-push-out')
    if (!__pushState) return
    try {
      const reg = await navigator.serviceWorker.ready
      if (__pushState.subscribed) {
        const sub = await reg.pushManager.getSubscription()
        if (sub) {
          // Tell the hub first, then drop the browser side — a failed hub call
          // leaves the row for the 404/410 self-heal instead of orphaning it.
          await fetch('/api/me/push/unsubscribe', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ endpoint: sub.endpoint }),
          })
          await sub.unsubscribe()
        }
      } else {
        const perm = await Notification.requestPermission()
        if (perm !== 'granted') { if (out) out.textContent = t('mePushDenied'); return }
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: pushKeyToBytes(__pushState.publicKey),
        })
        const body = sub.toJSON()
        body.ua = navigator.userAgent // display-only; server strips/bounds it
        const r = await fetch('/api/me/push/subscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        if (!r.ok) {
          // The hub refused the row — don't keep a browser subscription the
          // hub will never send to.
          await sub.unsubscribe().catch(() => {})
          const j = await r.json().catch(() => null)
          if (out) out.textContent = t('mePushFailed', j?.error || `HTTP ${r.status}`)
          return
        }
      }
      await refreshPushCard()
    } catch (err) {
      if (out) out.textContent = t('mePushFailed', err?.message || err)
    }
  }

  // Member-facing workflow catalog (Phase 14). DERIVED server-side from
  // workflows declaring surface.me.enabled for this caller's role — the
  // generic replacement for the old hardcoded allowlist. Each entry is
  // the PUBLIC projection: { id, label, description?, inputSchema } —
  // capability / userScopeField are deliberately NOT exposed.
  let __myWorkflows = []
  async function loadMyWorkflows() {
    const sel = document.getElementById('me-wf-select')
    const fields = document.getElementById('me-wf-form-fields')
    if (!sel || !fields) return
    sel.innerHTML = `<option>${escape(t('meLoading'))}</option>`
    try {
      const r = await fetch('/api/me/workflows')
      if (!r.ok) {
        sel.innerHTML = `<option value="">${escape(t('meNoWorkflows'))}</option>`
        fields.innerHTML = ''
        return
      }
      const j = await r.json()
      __myWorkflows = Array.isArray(j?.workflows) ? j.workflows : []
      if (__myWorkflows.length === 0) {
        sel.innerHTML = `<option value="">${escape(t('meNoWorkflowsYet'))}</option>`
        fields.innerHTML =
          `<p class="me-meta">${t('meNoMemberWorkflowsPre')}<code>surface.me</code>${t('meNoMemberWorkflowsPost')}</p>`
        return
      }
      sel.innerHTML = __myWorkflows
        .map((w) => `<option value="${escape(w.id)}">${escape(w.label || w.id)}</option>`)
        .join('')
      bindOnce(sel, 'change', renderWorkflowFields)
      renderWorkflowFields()
    } catch (err) {
      sel.innerHTML = `<option>${escape(t('meLoadFailedErr', err?.message || String(err)))}</option>`
    }
  }

  function renderWorkflowFields() {
    const sel = document.getElementById('me-wf-select')
    const fields = document.getElementById('me-wf-form-fields')
    if (!sel || !fields) return
    // WFEDIT-M4 — the editor body/status reference the PREVIOUSLY selected
    // workflow; reset them whenever the selection changes so a stale editor
    // can't be submitted against the wrong workflow.
    resetWorkflowEditor()
    const wf = __myWorkflows.find((w) => w.id === sel.value)
    const schema = wf && Array.isArray(wf.inputSchema) ? wf.inputSchema : []
    const desc = wf && wf.description ? `<p class="me-meta">${escape(wf.description)}</p>` : ''
    if (schema.length === 0) {
      fields.innerHTML = desc + `<p class="me-meta">${t('meWfNoFields')}</p>`
      return
    }
    fields.innerHTML = desc + schema.map(renderField).join('')
  }

  // Render one PayloadFieldSpec (the surface.me.inputSchema element shape)
  // as a labelled control. The payload key is `f.id` — NOT `f.name`; the
  // scope key is never in this list (forced server-side), so a member can
  // only ever run for themselves. `data-type` is read back at submit so
  // numbers go out as numbers.
  function renderField(f) {
    const id = f && f.id
    if (!id) return ''
    const idAttr = escape(id)
    const req = f.required ? ' *' : ''
    const reqAttr = f.required ? ' required' : ''
    const ph = escape(f.placeholder || '')
    const hint = f.hint ? `<small class="me-meta">${escape(f.hint)}</small>` : ''
    let control
    switch (f.type) {
      case 'textarea':
        control = `<textarea name="${idAttr}" data-type="textarea" rows="${Number(f.rows) || 4}" placeholder="${ph}"${reqAttr}></textarea>`
        break
      case 'number':
        control = `<input type="number" name="${idAttr}" data-type="number" placeholder="${ph}"${reqAttr}>`
        break
      case 'select': {
        const opts = Array.isArray(f.options) ? f.options : []
        control = `<select name="${idAttr}" data-type="select"${reqAttr}>${opts
          .map((o) => `<option value="${escape(o.value)}">${escape(o.label || o.value)}</option>`)
          .join('')}</select>`
        break
      }
      case 'file': {
        // Phase 19 P1-M5 — real uploader. The file is read at submit time
        // (submitDispatch uploads to /api/me/uploads → sends a file_ref block),
        // mirroring the admin wf-start form, so a file picked but never
        // submitted leaves no orphan artifact.
        const accept = f.accept ? ` accept="${escape(f.accept)}"` : ''
        const cap = typeof f.maxSizeMb === 'number' ? `<small class="me-meta">${t('meFieldMaxSize', escape(String(f.maxSizeMb)))}</small>` : ''
        control = `<input type="file" name="${idAttr}" data-type="file"${accept}${reqAttr}>${cap}<small class="me-upload-status" data-upload-status></small>`
        break
      }
      default: // 'text'
        control = `<input type="text" name="${idAttr}" data-type="text" placeholder="${ph}"${reqAttr}>`
    }
    return `<label>${escape(f.label || id)}${req}\n${control}\n${hint}</label>`
  }

  async function submitDispatch() {
    const sel = document.getElementById('me-wf-select')
    const fields = document.getElementById('me-wf-form-fields')
    const status = document.getElementById('me-dispatch-status')
    if (!sel || !fields || !status) return
    if (!sel.value) {
      status.className = 'me-status error'
      status.textContent = t('meSelectWfFirst')
      return
    }
    const payload = {}
    status.className = 'me-status'
    status.textContent = t('meSubmitting')
    // File fields upload at submit time (→ file_ref block), so we can't use a
    // sync forEach: a failed/required-missing upload aborts the whole dispatch.
    for (const el of fields.querySelectorAll('[name]')) {
      const key = el.getAttribute('name')
      if (!key) continue
      const dtype = el.getAttribute('data-type')
      if (dtype === 'file') {
        const ok = await collectFileField(el, key, payload, status)
        if (!ok) return // upload failed / required missing — message already set
        continue
      }
      if (dtype === 'number') {
        if (el.value === '') continue // leave unset rather than send NaN
        payload[key] = Number(el.value)
        continue
      }
      payload[key] = el.value
    }
    try {
      const r = await fetch('/api/me/dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workflowId: sel.value, payload }),
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) {
        status.className = 'me-status error'
        status.textContent = j?.error || t('meDispatchFailedHttp', r.status)
        return
      }
      status.className = 'me-status ok'
      status.textContent = t('meDispatched', j?.runId || j?.taskId || 'ok')
      // Refresh reports — the new run might already have produced an artifact
      // for fast workflows; for slow ones the user can hit refresh later.
      // Also refresh the runs list so the just-triggered run shows up.
      setTimeout(loadMyReports, 800)
      setTimeout(loadMyRuns, 800)
    } catch (err) {
      status.className = 'me-status error'
      status.textContent = t('meDispatchFailedErr', err?.message || err)
    }
  }

  // ===== WFEDIT-M4 — natural-language workflow editing (OpenClaw-style) =====
  //
  // The member describes a change in plain language; the host runs it through
  // the assistant, RE-PARSES, and enforces the cross-hub entry/exit lock
  // (enforceEditBoundary) before saving a new revision on the SAME workflow.
  // This panel just drives `GET .../editable` (show current YAML + the locked
  // boundary) and `POST .../edit { instruction }` (apply / echo violations).
  // The boundary is enforced server-side — the 🔒 notice here is honest UX,
  // not the security control.

  // WFEDIT-D3 — this edit session's conversation (client-held; the hub stores
  // nothing between requests). Each turn: {instruction, outcome, ok}. Sent with
  // every edit so the AI resolves "再…一点 / 改回去" references, and rendered as
  // a chat log. Reset whenever the editor opens (a new selection = new session).
  let editChat = []

  function resetWorkflowEditor() {
    editChat = []
    const body = document.getElementById('me-wf-edit-body')
    const status = document.getElementById('me-wf-edit-status')
    if (body) {
      body.innerHTML = ''
      delete body.dataset.workflowId
    }
    if (status) {
      status.className = 'me-status'
      status.textContent = ''
    }
  }

  // Render the locked-boundary notice. For a cross-hub workflow this lists the
  // trigger (ingress) + each off-hub egress step — the parts a member may NOT
  // touch. For a purely-local one only the trigger is pinned, so the member has
  // OpenClaw-style freedom over every step's logic.
  function renderEditBoundary(r) {
    const b = (r && r.boundary) || { trigger: '', egress: [] }
    const triggerLi = `<li>${t('meWfEditTrigger')}<code>${escape(b.trigger || '')}</code></li>`
    if (r && r.crossHub && Array.isArray(b.egress) && b.egress.length) {
      const egressLis = b.egress
        .map((e) => {
          const dc =
            Array.isArray(e.dataClasses) && e.dataClasses.length
              ? t('meWfEditDataClasses', e.dataClasses.map(escape).join(', '))
              : ''
          return `<li>${t('meWfEditEgressStep')}<code>${escape(e.stepId || '')}</code>${t(
            'meWfEditEgressArrow',
          )}<code>${escape(e.capability || '')}</code>${dc}</li>`
        })
        .join('')
      return (
        `<div class="me-wf-edit-locked"><strong>${t('meWfEditLockedTitle')}</strong>` +
        `<ul>${triggerLi}${egressLis}</ul></div>`
      )
    }
    return (
      `<div class="me-wf-edit-local"><strong>${t('meWfEditLocalTitlePre')}</strong>` +
      `${t('meWfEditLocalTitlePost')}<code>${escape(b.trigger || '')}</code>${t('meWfEditLocalTitleEnd')}</div>`
    )
  }

  // Fill the editor body from an `editable` payload (boundary + current YAML +
  // instruction form). Pure body render — never touches the status line, so the
  // post-edit refresh can keep the success message while showing new YAML.
  function renderEditorBody(j) {
    const body = document.getElementById('me-wf-edit-body')
    if (!body) return
    const editable = j && j.editable !== false
    const yaml = String((j && j.yaml) || '')
    body.innerHTML =
      renderEditBoundary(j) +
      `<details class="me-wf-edit-yaml"><summary>${t('meWfEditViewYaml')}</summary><pre>${escape(
        yaml,
      )}</pre></details>` +
      (editable
        ? `<label>${t('meWfEditInstructionLabel')}\n` +
          `<textarea id="me-wf-edit-instruction" rows="3" placeholder="${escape(t('meWfEditInstructionPlaceholder'))}"></textarea></label>` +
          `<button id="me-wf-edit-submit" type="button" class="me-primary-btn">${t('meWfEditApplyBtn')}</button>`
        : `<p class="me-meta">${t('meWfEditNotEditable')}</p>`)
    if (j && j.workflowId) body.dataset.workflowId = j.workflowId
    if (editable) {
      document.getElementById('me-wf-edit-submit')?.addEventListener('click', submitWorkflowEdit)
    }
  }

  async function loadWorkflowEditor() {
    const sel = document.getElementById('me-wf-select')
    const status = document.getElementById('me-wf-edit-status')
    if (!sel || !status) return
    if (!sel.value) {
      status.className = 'me-status error'
      status.textContent = t('meWfEditSelectFirst')
      return
    }
    resetWorkflowEditor()
    status.textContent = t('meLoading')
    try {
      const r = await fetch(`/api/me/workflows/${encodeURIComponent(sel.value)}/editable`)
      const j = await r.json().catch(() => ({}))
      if (!r.ok || !j || j.ok === false) {
        status.className = 'me-status error'
        status.textContent = editorErrorText(r.status, j)
        return
      }
      status.className = 'me-status'
      status.textContent = ''
      // editableView returns the workflowId; fall back to the selected one.
      if (!j.workflowId) j.workflowId = sel.value
      renderEditorBody(j)
    } catch (err) {
      status.className = 'me-status error'
      status.textContent = t('meLoadFailedErr', err?.message || err)
    }
  }

  async function submitWorkflowEdit() {
    const body = document.getElementById('me-wf-edit-body')
    const status = document.getElementById('me-wf-edit-status')
    const ta = document.getElementById('me-wf-edit-instruction')
    if (!body || !status || !ta) return
    const workflowId = body.dataset.workflowId
    const instruction = (ta.value || '').trim()
    if (!workflowId) {
      status.className = 'me-status error'
      status.textContent = t('meWfEditOpenFirst')
      return
    }
    if (!instruction) {
      status.className = 'me-status error'
      status.textContent = t('meWfEditDescribeFirst')
      return
    }
    status.className = 'me-status'
    status.textContent = t('meWfEditAiWorking')
    try {
      const r = await fetch(`/api/me/workflows/${encodeURIComponent(workflowId)}/edit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // D3: prior turns (NOT this one) ride along so the AI has the session
        // context. Failed turns included — they say what was rejected.
        // D4: stream=true asks for NDJSON (live typing). Errors raised before
        // the stream opens (auth / rate-limit / 503) still come back as plain
        // JSON, so both shapes are handled below.
        body: JSON.stringify({
          instruction,
          stream: true,
          history: editChat.map((t) => ({ instruction: t.instruction, outcome: t.outcome })),
        }),
      })
      let j
      if ((r.headers.get('content-type') || '').includes('application/x-ndjson') && r.body) {
        j = await readEditStream(r)
        removeEditStreamPane()
        if (!j) {
          status.className = 'me-status error'
          status.textContent = t('meWfEditStreamBroken')
          return
        }
      } else {
        j = await r.json().catch(() => ({}))
      }
      if (r.ok && j && j.ok !== false) {
        status.className = 'me-status ok'
        const applied = j.applied === 'published' ? t('meWfEditPublished') : t('meWfEditDraftSaved')
        status.innerHTML = t('meWfEditSuccessLine', applied, j.explanation ? escape(j.explanation) : '')
        editChat.push({
          instruction,
          outcome: t('meWfEditChatSuccess', applied, j.explanation || '').trim(),
          ok: true,
        })
        // The edit may have changed the inputs — refresh the editor (new YAML)
        // without clobbering this success message. The dispatch form above is
        // refreshed on the next home render; we keep the selection stable here.
        await refreshEditorBody(workflowId)
        appendEditDiff(j.diff)
        renderEditChat()
        return
      }
      // Failure. A boundary_locked rejection gets the per-violation detail list
      // so the member sees exactly which cross-hub part they tried to move.
      status.className = 'me-status error'
      const errText = editorErrorText(r.status, j)
      let html = escape(errText)
      const violations =
        j && Array.isArray(j.violations) && j.violations.length
          ? j.violations.map((v) => (v && (v.detail || v.kind)) || '').filter(Boolean)
          : []
      if (violations.length) {
        html += '<ul>' + violations.map((v) => `<li>${escape(v)}</li>`).join('') + '</ul>'
      }
      status.innerHTML = html
      // A refused turn is still conversation — "换个说法" needs to know what
      // was just rejected. (Transport errors below are not: no AI saw them.)
      editChat.push({
        instruction,
        outcome: t('meWfEditChatFailure', errText, violations.length ? violations.join('; ') : ''),
        ok: false,
      })
      renderEditChat()
    } catch (err) {
      removeEditStreamPane()
      status.className = 'me-status error'
      status.textContent = t('meWfEditSaveFailedErr', err?.message || err)
    }
  }

  // Re-fetch `editable` for the same workflow and re-render the body only,
  // leaving the status line (a success message) intact. Best-effort.
  async function refreshEditorBody(workflowId) {
    try {
      const r = await fetch(`/api/me/workflows/${encodeURIComponent(workflowId)}/editable`)
      const j = await r.json().catch(() => ({}))
      if (r.ok && j && j.ok !== false) {
        if (!j.workflowId) j.workflowId = workflowId
        renderEditorBody(j)
      }
    } catch {
      /* keep the success message; the next manual reload will resync */
    }
  }

  // WFEDIT-D4 — consume the NDJSON edit stream: paint `chunk` lines into the
  // live-typing pane as they arrive, return the final `result` line (or null
  // when the connection died before one arrived).
  async function readEditStream(r) {
    const reader = r.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let result = null
    const handleLine = (line) => {
      if (!line.trim()) return
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (msg && msg.kind === 'chunk' && typeof msg.text === 'string') appendEditStreamText(msg.text)
      else if (msg && msg.kind === 'result') result = msg
    }
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          handleLine(buf.slice(0, nl))
          buf = buf.slice(nl + 1)
        }
      }
      if (buf) handleLine(buf)
    } catch {
      /* dropped mid-stream — caller treats a missing result as the error */
    }
    return result
  }

  // The blue live-typing pane (the /me twin of the admin assist preview).
  // Created on the first chunk, just above the instruction form; torn down
  // once the result lands — the diff + chat then carry the durable outcome.
  function ensureEditStreamPane() {
    const body = document.getElementById('me-wf-edit-body')
    if (!body) return null
    let el = body.querySelector('.me-wf-stream')
    if (!el) {
      el = document.createElement('div')
      el.className = 'me-wf-stream'
      el.innerHTML = `<div class="me-wf-stream-head">${t('meWfEditAiTyping')}</div><pre></pre>`
      const label = body.querySelector('label')
      if (label) label.before(el)
      else body.appendChild(el)
    }
    return el
  }

  function appendEditStreamText(text) {
    const el = ensureEditStreamPane()
    if (!el) return
    const pre = el.querySelector('pre')
    if (!pre) return
    pre.textContent += text
    pre.scrollTop = pre.scrollHeight
  }

  function removeEditStreamPane() {
    document.querySelector('#me-wf-edit-body .me-wf-stream')?.remove()
  }

  // WFEDIT-D2 — show what the AI actually changed. The host edit pipeline is
  // the only place holding both sides of the same run, so the diff arrives in
  // the response; this stays a dumb renderer. Must run AFTER refreshEditorBody
  // because that re-render replaces the whole body.
  function appendEditDiff(diff) {
    const body = document.getElementById('me-wf-edit-body')
    if (!body || !Array.isArray(diff)) return
    if (!diff.some((l) => l && (l.kind === 'add' || l.kind === 'del'))) return
    const el = document.createElement('details')
    el.className = 'me-wf-diff'
    el.open = true
    el.innerHTML =
      `<summary>${t('meWfEditViewDiff')}</summary>` +
      `<div class="me-wf-diff-rows">${renderDiffRows(diff)}</div>`
    const yamlDetails = body.querySelector('.me-wf-edit-yaml')
    if (yamlDetails) yamlDetails.before(el)
    else body.prepend(el)
  }

  // Collapse long unchanged runs to "… N 行未变 …", keeping 2 context lines
  // next to each change (none at the very start/end of the file).
  function renderDiffRows(diff) {
    const out = []
    let i = 0
    while (i < diff.length) {
      if (!diff[i] || diff[i].kind !== 'same') {
        out.push(diffRow(diff[i]))
        i++
        continue
      }
      let j = i
      while (j < diff.length && diff[j] && diff[j].kind === 'same') j++
      const keepHead = i === 0 ? 0 : 2
      const keepTail = j === diff.length ? 0 : 2
      if (j - i > keepHead + keepTail + 1) {
        for (let k = i; k < i + keepHead; k++) out.push(diffRow(diff[k]))
        out.push(`<div class="me-wf-diff-skip">${escape(t('meWfDiffSkip', j - i - keepHead - keepTail))}</div>`)
        for (let k = j - keepTail; k < j; k++) out.push(diffRow(diff[k]))
      } else {
        for (let k = i; k < j; k++) out.push(diffRow(diff[k]))
      }
      i = j
    }
    return out.join('')
  }

  function diffRow(l) {
    const kind = l && l.kind === 'add' ? 'add' : l && l.kind === 'del' ? 'del' : 'same'
    const sign = kind === 'add' ? '+' : kind === 'del' ? '-' : ' '
    return `<div class="me-wf-diff-${kind}">${sign} ${escape(String((l && l.text) || ''))}</div>`
  }

  // WFEDIT-D3 — render the session's conversation just above the instruction
  // form (chat mental model: history on top, input at the bottom). Creates or
  // updates in place, so it works on both paths: after a success the body was
  // re-rendered (div gone, recreate); after a refusal it wasn't (update).
  function renderEditChat() {
    const body = document.getElementById('me-wf-edit-body')
    if (!body) return
    let el = body.querySelector('.me-wf-chat')
    if (!editChat.length) {
      if (el) el.remove()
      return
    }
    if (!el) {
      el = document.createElement('div')
      el.className = 'me-wf-chat'
      const label = body.querySelector('label')
      if (label) label.before(el)
      else body.appendChild(el)
    }
    el.innerHTML =
      `<h4>${t('meWfEditChatHistory')}</h4>` +
      editChat
        .map(
          (turn) =>
            `<div class="me-wf-chat-turn"><div class="me-wf-chat-user">${t('meWfEditChatYou')}${escape(turn.instruction)}</div>` +
            `<div class="me-wf-chat-outcome${turn.ok ? '' : ' err'}">${escape(turn.outcome || '')}</div></div>`,
        )
        .join('')
  }

  // Friendly message for an editor error response. Prefers the server's human
  // text, then maps a few well-known reason codes, then falls back to status.
  function editorErrorText(httpStatus, j) {
    const msg = j && (j.message || j.error)
    if (msg) return String(msg)
    const code = j && j.code
    const byCode = {
      forbidden: t('meWfErrForbidden'),
      not_found: t('meWfErrNotFound'),
      no_source: t('meWfErrNoSource'),
      under_review: t('meWfErrUnderReview'),
      archived: t('meWfErrArchived'),
      boundary_locked: t('meWfErrBoundaryLocked'),
      assistant_failed: t('meWfErrAssistantFailed'),
      parse_failed: t('meWfErrParseFailed'),
      id_changed: t('meWfErrIdChanged'),
      structure_failed: t('meWfErrStructureFailed'),
      assistant_unavailable: t('meWfErrAssistantUnavailable'),
    }
    if (code && byCode[code]) return byCode[code]
    return t('meOpFailedHttp', httpStatus)
  }

  // ===== ARCH-M7 — workflow architect: NL create + explain (member SPA) ======
  //
  // Two plain-language workflow tools sitting on the SAME architect agent the
  // admin console uses (capability workflow:assist). CREATE authors a brand-new
  // DRAFT from one sentence — the host rejects any cross-hub egress, so members
  // are local-only. EXPLAIN narrates the selected catalog workflow at a chosen
  // depth (一句话/简要/详细). Both emit a pure `graph` projection of the YAML
  // that the shared standalone renderer (window.GotongWorkflowGraph — the same
  // module the admin dialog uses) draws inline as a downloadable SVG. The depth
  // only affects the prose; the YAML + graph are identical at every depth.

  // The depth each panel last picked (client-only UI state; 'brief' = default,
  // which leaves author-mode behaviour unchanged vs not sending a depth at all).
  let createDepth = 'brief'
  let explainDepth = 'brief'
  // This authoring conversation (client-held; the hub stores nothing between
  // requests). Sent with each create so a follow-up like「再加一步让我确认 /
  // 改成每天触发」refines the SAME draft instead of starting over.
  let createChat = []

  // Wire a depth button-group: a click sets the active button + reports the
  // chosen depth via `setDepth`. Idempotent (bindOnce), so it survives the
  // home re-renders. Delegated — the buttons are static in app.html.
  function bindDepthGroup(groupId, setDepth) {
    const group = document.getElementById(groupId)
    if (!group) return
    bindOnce(group, 'click', (e) => {
      const btn = e.target.closest('.me-depth-btn')
      if (!btn || !group.contains(btn)) return
      const depth = btn.getAttribute('data-depth')
      if (!depth) return
      for (const b of group.querySelectorAll('.me-depth-btn')) b.classList.toggle('is-active', b === btn)
      setDepth(depth)
    })
  }

  // Render an architect result (create OR explain) into `body`: the inline SVG
  // flowchart (+ a download-SVG link), the narration, and a collapsed YAML
  // view. The graph is drawn by the shared standalone module so the admin +
  // member renderers never diverge — `window.Gotong.t` is the live i18n dict
  // it expects (NOT this file's `t` function). `headKey` titles the section.
  function renderArchitectResult(body, j, headKey) {
    if (!body) return
    const yaml = String((j && j.yaml) || '')
    const explanation = String((j && j.explanation) || '')
    const wid = (j && j.workflowId) || 'workflow'
    const parts = []
    if (headKey) parts.push(`<h4 class="me-wf-arch-head">${t(headKey, escape(wid))}</h4>`)
    // The diagram — only when the YAML parsed (graph present) AND the shared
    // renderer is loaded. The download link carries a self-contained data: URL
    // (embedded styles) so a saved .svg opens legible on its own.
    const G = window.GotongWorkflowGraph
    if (j && j.graph && G) {
      const svg = G.renderWorkflowGraphSvg(j.graph, { t: window.Gotong.t, escapeHtml: escape })
      const href = G.svgDownloadHref(svg)
      parts.push(
        `<div class="me-wf-arch-graph">${svg}</div>` +
          G.graphLegend({ t: window.Gotong.t, escapeHtml: escape }) +
          `<a class="me-secondary-btn me-wf-arch-dl" href="${href}" download="${escape(wid)}.svg">${t('meWfArchDownloadSvg')}</a>`,
      )
    }
    if (explanation) parts.push(`<div class="me-wf-arch-explanation">${escape(explanation)}</div>`)
    if (yaml) {
      parts.push(
        `<details class="me-wf-arch-yaml"><summary>${t('meWfArchViewYaml')}</summary><pre>${escape(yaml)}</pre></details>`,
      )
    }
    body.innerHTML = parts.join('')
  }

  // The create conversation log (above the depth picker). Recreated each turn;
  // empty → cleared. Mirrors the editor's chat so refinements read as a thread.
  function renderCreateChat() {
    const el = document.getElementById('me-wf-create-chat')
    if (!el) return
    if (!createChat.length) {
      el.innerHTML = ''
      return
    }
    el.innerHTML =
      `<div class="me-wf-chat"><h4>${t('meWfCreateChatHistory')}</h4>` +
      createChat
        .map(
          (turn) =>
            `<div class="me-wf-chat-turn"><div class="me-wf-chat-user">${t('meWfCreateChatYou')}${escape(turn.instruction)}</div>` +
            `<div class="me-wf-chat-outcome${turn.ok ? '' : ' err'}">${escape(turn.outcome || '')}</div></div>`,
        )
        .join('') +
      `</div>`
  }

  async function submitWorkflowCreate() {
    const ta = document.getElementById('me-wf-create-instruction')
    const body = document.getElementById('me-wf-create-body')
    const status = document.getElementById('me-wf-create-status')
    if (!ta || !body || !status) return
    const instruction = (ta.value || '').trim()
    if (!instruction) {
      status.className = 'me-status error'
      status.textContent = t('meWfCreateDescribeFirst')
      return
    }
    status.className = 'me-status'
    status.textContent = t('meWfArchWorking')
    body.innerHTML = ''
    try {
      const r = await fetch('/api/me/workflows/create', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // stream=true → NDJSON live typing. Errors raised before the stream
        // opens (auth / rate-limit / 503) still come back as plain JSON, so
        // both shapes are handled below. Prior turns ride along as `history`.
        body: JSON.stringify({
          instruction,
          detail: createDepth,
          stream: true,
          history: createChat.map((c) => ({ instruction: c.instruction, outcome: c.outcome })),
        }),
      })
      let j
      if ((r.headers.get('content-type') || '').includes('application/x-ndjson') && r.body) {
        j = await readArchStream(r, 'me-wf-create-body')
        removeArchStreamPane('me-wf-create-body')
        if (!j) {
          status.className = 'me-status error'
          status.textContent = t('meWfArchStreamBroken')
          return
        }
      } else {
        j = await r.json().catch(() => ({}))
      }
      if (r.ok && j && j.ok !== false) {
        status.className = 'me-status ok'
        status.textContent = t('meWfCreateSuccessLine', String(j.workflowId || ''))
        renderArchitectResult(body, j, 'meWfCreateResultHead')
        createChat.push({ instruction, outcome: t('meWfCreateChatSuccess', String(j.workflowId || '')), ok: true })
        renderCreateChat()
        // A freshly authored DRAFT isn't in the published /me catalog, so the
        // dispatch / edit selects above don't change — nothing else to refresh.
        return
      }
      status.className = 'me-status error'
      const errText = archErrorText(r.status, j)
      status.textContent = errText
      createChat.push({ instruction, outcome: t('meWfCreateChatFailure', errText), ok: false })
      renderCreateChat()
    } catch (err) {
      removeArchStreamPane('me-wf-create-body')
      status.className = 'me-status error'
      status.textContent = t('meWfArchSaveFailedErr', err?.message || err)
    }
  }

  async function submitWorkflowExplain() {
    const sel = document.getElementById('me-wf-select')
    const body = document.getElementById('me-wf-explain-body')
    const status = document.getElementById('me-wf-explain-status')
    if (!sel || !body || !status) return
    if (!sel.value) {
      status.className = 'me-status error'
      status.textContent = t('meWfExplainSelectFirst')
      return
    }
    status.className = 'me-status'
    status.textContent = t('meWfArchWorking')
    body.innerHTML = ''
    try {
      const r = await fetch(`/api/me/workflows/${encodeURIComponent(sel.value)}/explain`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ detail: explainDepth, stream: true }),
      })
      let j
      if ((r.headers.get('content-type') || '').includes('application/x-ndjson') && r.body) {
        j = await readArchStream(r, 'me-wf-explain-body')
        removeArchStreamPane('me-wf-explain-body')
        if (!j) {
          status.className = 'me-status error'
          status.textContent = t('meWfArchStreamBroken')
          return
        }
      } else {
        j = await r.json().catch(() => ({}))
      }
      if (r.ok && j && j.ok !== false) {
        status.className = 'me-status'
        status.textContent = ''
        renderArchitectResult(body, j, 'meWfExplainResultHead')
        return
      }
      status.className = 'me-status error'
      status.textContent = archErrorText(r.status, j)
    } catch (err) {
      removeArchStreamPane('me-wf-explain-body')
      status.className = 'me-status error'
      status.textContent = t('meWfArchLoadFailedErr', err?.message || err)
    }
  }

  // Consume the architect NDJSON stream: paint `chunk` lines into the live pane
  // inside `bodyId`, return the final `result` line (or null when the stream
  // died first). Same wire shape as the editor stream — kept separate so the
  // pane id is parameterised (two panels can stream independently).
  async function readArchStream(r, bodyId) {
    const reader = r.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let result = null
    const handleLine = (line) => {
      if (!line.trim()) return
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (msg && msg.kind === 'chunk' && typeof msg.text === 'string') appendArchStreamText(bodyId, msg.text)
      else if (msg && msg.kind === 'result') result = msg
    }
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          handleLine(buf.slice(0, nl))
          buf = buf.slice(nl + 1)
        }
      }
      if (buf) handleLine(buf)
    } catch {
      /* dropped mid-stream — caller treats a missing result as the error */
    }
    return result
  }

  function ensureArchStreamPane(bodyId) {
    const body = document.getElementById(bodyId)
    if (!body) return null
    let el = body.querySelector('.me-wf-stream')
    if (!el) {
      el = document.createElement('div')
      el.className = 'me-wf-stream'
      el.innerHTML = `<div class="me-wf-stream-head">${t('meWfArchAiTyping')}</div><pre></pre>`
      body.appendChild(el)
    }
    return el
  }

  function appendArchStreamText(bodyId, text) {
    const el = ensureArchStreamPane(bodyId)
    if (!el) return
    const pre = el.querySelector('pre')
    if (!pre) return
    pre.textContent += text
    pre.scrollTop = pre.scrollHeight
  }

  function removeArchStreamPane(bodyId) {
    document.querySelector(`#${bodyId} .me-wf-stream`)?.remove()
  }

  // Friendly message for a create / explain error response. Prefers the
  // server's human text, then maps a few reason codes (some shared with the
  // editor), then falls back to the HTTP status.
  function archErrorText(httpStatus, j) {
    const msg = j && (j.message || j.error)
    if (msg) return String(msg)
    const code = j && j.code
    const byCode = {
      not_wired: t('meWfErrAssistantUnavailable'),
      bad_request: t('meWfArchBadRequest'),
      forbidden: t('meWfErrForbidden'),
      not_found: t('meWfErrNotFound'),
      no_source: t('meWfErrNoSource'),
      cross_hub: t('meWfArchCrossHub'),
      id_exists: t('meWfArchIdExists'),
      draft_cap: t('meWfArchDraftCap'),
      assistant_failed: t('meWfErrAssistantFailed'),
      parse_failed: t('meWfErrParseFailed'),
      structure_failed: t('meWfErrStructureFailed'),
      assistant_unavailable: t('meWfErrAssistantUnavailable'),
      internal: t('meWfArchInternal'),
    }
    if (code && byCode[code]) return byCode[code]
    return t('meOpFailedHttp', httpStatus)
  }

  // ===== SW-M7 — hub steward ("管家") chat panel =============================
  //
  // A member describes what they want; the steward PROPOSES classified actions
  // (the host LLM call + server-side tiering). Each action is previewed with a
  // tier badge, then the member applies it: a SAFE action runs inline, a
  // DANGEROUS (delete) / CROSS-HUB workflow edit is parked in the inbox for a
  // second confirmation (the user's two hard constraints — enforced server-side;
  // this panel only previews + drives plan/apply). The tier the client shows is
  // advisory UI; `apply` re-derives it server-side and never trusts the client.

  // The classified actions from the LAST plan, indexed so an apply click can
  // forward the chosen action VERBATIM to the server (which re-validates it).
  let stewardActions = []
  // This steward conversation (client-held; the hub stores nothing between
  // requests). Sent with each plan so follow-ups like "再简单点" resolve.
  let stewardChat = []

  async function submitStewardPlan() {
    const input = document.getElementById('me-steward-input')
    const status = document.getElementById('me-steward-status')
    const output = document.getElementById('me-steward-output')
    if (!input || !status || !output) return
    const instruction = (input.value || '').trim()
    if (!instruction) {
      status.className = 'me-status error'
      status.textContent = t('meStewardEmptyInput')
      return
    }
    status.className = 'me-status'
    status.textContent = t('meStewardThinking')
    try {
      const r = await fetch('/api/me/steward/plan', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // NA-M6a: stream=true asks for NDJSON (live typing). Errors raised
        // before the stream opens (rate-limit / 503 / bad body) still come
        // back as plain JSON, so both shapes are handled below.
        body: JSON.stringify({ instruction, stream: true, history: stewardChat.slice(-12) }),
      })
      let j
      if ((r.headers.get('content-type') || '').includes('application/x-ndjson') && r.body) {
        j = await readNdjsonStream(r, paintStewardTyping)
        removeStewardTyping()
        if (!j) {
          status.className = 'me-status error'
          status.textContent = t('meStewardStreamBroken')
          return
        }
      } else {
        j = await r.json().catch(() => ({}))
      }
      if (!r.ok || !j || typeof j !== 'object' || j.ok === false || !Array.isArray(j.actions)) {
        status.className = 'me-status error'
        status.textContent = (j && (j.error || j.message)) || t('meOpFailedHttp', r.status)
        return
      }
      status.className = 'me-status'
      status.textContent = ''
      // Multi-step memory: record the turn so the next instruction can refer back.
      stewardChat.push({ role: 'user', content: instruction })
      if (j.reply) stewardChat.push({ role: 'assistant', content: String(j.reply) })
      input.value = ''
      renderStewardProposal(j)
    } catch (err) {
      removeStewardTyping()
      status.className = 'me-status error'
      status.textContent = t('meStewardPlanFailed', err?.message || err)
    }
  }

  // NA-M6a/M6b — consume a WFEDIT-D4 NDJSON stream: accumulate chunk text and
  // hand the growing raw string to `onRaw` (the caller's typing painter);
  // return the terminal `result` line, or null on a dropped connection. The
  // steward passes a partial-JSON extractor; quick-chat paints text verbatim.
  async function readNdjsonStream(r, onRaw) {
    const reader = r.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let raw = ''
    let result = null
    const handleLine = (line) => {
      if (!line.trim()) return
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (msg && msg.kind === 'chunk' && typeof msg.text === 'string') {
        raw += msg.text
        onRaw(raw)
      } else if (msg && msg.kind === 'result') result = msg
    }
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          handleLine(buf.slice(0, nl))
          buf = buf.slice(nl + 1)
        }
      }
      if (buf) handleLine(buf)
    } catch {
      /* dropped mid-stream — caller treats a missing result as the error */
    }
    return result
  }

  // Pull the partial value of `"reply": "…"` out of the accumulating JSON.
  // Incomplete escapes at the tail (a lone `\`, a cut-off `\u12`) are clipped
  // before decoding so a chunk boundary can never paint garbage. Returns null
  // until the reply field starts — the pane then shows the header line alone.
  function extractPartialReply(raw) {
    const m = /"reply"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(raw)
    if (!m) return null
    let s = m[1]
    if (/(?:^|[^\\])(?:\\\\)*\\$/.test(s)) s = s.slice(0, -1)
    s = s.replace(/\\u[0-9a-fA-F]{0,3}$/, '')
    return s.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, g) =>
      g[0] === 'u'
        ? String.fromCharCode(parseInt(g.slice(1), 16))
        : { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/' }[g] || g,
    )
  }

  // The steward twin of the workflow-editor typing pane (same .me-wf-stream
  // look). Prepended above the previous proposal; renderStewardProposal's
  // wholesale innerHTML replace (or removeStewardTyping on error) clears it.
  function paintStewardTyping(raw) {
    const out = document.getElementById('me-steward-output')
    if (!out) return
    let el = out.querySelector('.me-steward-typing')
    if (!el) {
      el = document.createElement('div')
      el.className = 'me-wf-stream me-steward-typing'
      el.innerHTML = `<div class="me-wf-stream-head">${escape(t('meStewardTyping'))}</div><pre></pre>`
      out.prepend(el)
    }
    const partial = extractPartialReply(raw)
    const pre = el.querySelector('pre')
    if (pre && partial) pre.textContent = partial
  }

  function removeStewardTyping() {
    const el = document.querySelector('#me-steward-output .me-steward-typing')
    if (el) el.remove()
  }

  // Render the steward's reply + one card per proposed action. `stewardActions`
  // is replaced so the apply handler reads the actions THIS proposal carried.
  function renderStewardProposal(j) {
    const out = document.getElementById('me-steward-output')
    if (!out) return
    stewardActions = Array.isArray(j.actions) ? j.actions : []
    const reply = j && j.reply ? `<div class="me-steward-reply">${escape(String(j.reply))}</div>` : ''
    const cards = stewardActions.map((ca, idx) => stewardActionCard(ca, idx)).join('')
    const note = stewardActions.length === 0 ? `<p class="me-meta">${t('meStewardNoActions')}</p>` : ''
    out.innerHTML = reply + cards + note
  }

  // One proposed action as a card. `inspect` is a read-only answer (no button);
  // `refuse` / forbidden is a grey out-of-scope note (no button); everything else
  // gets an apply button labelled by tier (safe → 执行 / gated → 提交审批).
  function stewardActionCard(ca, idx) {
    const action = (ca && ca.action) || {}
    const kind = action.kind
    const tier = (ca && ca.tier) || 'safe'
    const summary = (ca && ca.summary) || ''
    if (kind === 'inspect') {
      return `<div class="me-steward-card inspect"><div class="me-steward-answer">${escape(String(action.answer || summary))}</div></div>`
    }
    if (kind === 'refuse' || tier === 'forbidden') {
      const reason = String(action.reason || summary)
      return (
        `<div class="me-steward-card forbidden">${stewardTierBadge('forbidden')}` +
        `<div class="me-steward-summary">${escape(t('meStewardForbiddenNote'))}${escape(reason)}</div></div>`
      )
    }
    const gated = tier === 'dangerous' || tier === 'cross_hub'
    const label = gated ? t('meStewardSubmitApproval') : t('meStewardApply')
    return (
      `<div class="me-steward-card" data-idx="${idx}">` +
      stewardTierBadge(tier) +
      `<div class="me-steward-summary">${escape(summary)}</div>` +
      `<button type="button" class="me-primary-btn me-steward-apply-btn" data-idx="${idx}">${escape(label)}</button>` +
      `<div class="me-steward-result"></div></div>`
    )
  }

  function stewardTierBadge(tier) {
    const map = {
      safe: ['safe', t('meStewardTierSafe')],
      dangerous: ['dangerous', t('meStewardTierDangerous')],
      cross_hub: ['cross-hub', t('meStewardTierCrossHub')],
      forbidden: ['forbidden', t('meStewardTierForbidden')],
    }
    const pair = map[tier] || map.safe
    return `<span class="me-steward-tier ${pair[0]}">${escape(pair[1])}</span>`
  }

  // Delegated: an apply/submit button inside a card, or a go-to-inbox link.
  function onStewardOutputClick(ev) {
    const applyBtn = ev.target.closest && ev.target.closest('.me-steward-apply-btn')
    if (applyBtn) {
      applyStewardAction(applyBtn)
      return
    }
    const inboxBtn = ev.target.closest && ev.target.closest('.me-steward-goto-inbox')
    if (inboxBtn) gotoMyInbox()
  }

  // ease-of-use ⑨-M1 (B1) — one-tap starter prompts. The chip's visible text
  // is already localized by applyStaticI18n, so we just copy it into the
  // steward box (WYSIWYG) and focus, leaving the user free to edit before
  // asking. Delegated on the stable #me-steward-suggest container.
  function onStewardSuggestClick(ev) {
    const chip = ev.target.closest && ev.target.closest('.me-steward-chip')
    if (!chip) return
    const input = document.getElementById('me-steward-input')
    if (!input) return
    input.value = chip.textContent.trim()
    input.focus()
  }

  async function applyStewardAction(btn) {
    const idx = Number(btn.dataset.idx)
    const ca = stewardActions[idx]
    if (!ca || !ca.action) return
    const card = btn.closest('.me-steward-card')
    const resultEl = card && card.querySelector('.me-steward-result')
    const prev = btn.textContent
    btn.disabled = true
    btn.textContent = t('meStewardApplying')
    try {
      const r = await fetch('/api/me/steward/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // The action is forwarded VERBATIM — the server re-validates + re-tiers it.
        body: JSON.stringify({ action: ca.action }),
      })
      const j = await r.json().catch(() => ({}))
      renderStewardResult(resultEl, btn, r, j)
      recordStewardOutcome(ca.action, r, j)
    } catch (err) {
      if (resultEl) {
        resultEl.className = 'me-steward-result error'
        resultEl.textContent = t('meStewardApplyFailed', err?.message || err)
      }
      btn.disabled = false
      btn.textContent = prev
    }
  }

  // Record a TERMINAL apply outcome into the conversation so the next plan POST
  // round-trips it: the host folds `{kind,status,subject}` into a `[执行结果] …`
  // line and the steward builds its next step on what already ran. Only the
  // whitelisted shape is sent — the host re-validates kind/status and renders the
  // text itself, so a client can't inject a "succeeded" narrative. An `invalid` /
  // transport error left the button live to retry, so it's not recorded.
  function recordStewardOutcome(action, r, j) {
    const kind = action && action.kind
    if (!kind) return
    const raw = j && j.status
    let status = null
    if (r.ok && raw === 'done') status = 'done'
    else if (raw === 'pending_approval' || raw === 'needs_approval') status = 'pending_approval'
    else if (raw === 'refused') status = 'refused'
    if (!status) return
    stewardChat.push({ role: 'assistant', content: '', result: { kind, status, subject: stewardSubjectOf(action, j) } })
  }

  // The thing an action acted on, for the result line. Reads only non-secret
  // identifier fields (never an env-var value / secret); the host clips it anyway.
  function stewardSubjectOf(action, j) {
    const res = (j && j.result) || {}
    const fromResult = res.agent && (res.agent.id || res.agent.label)
    const fromAction =
      action &&
      (action.id ||
        action.agentId ||
        action.workflowId ||
        action.handle ||
        action.provider ||
        action.credentialId ||
        action.peerId)
    return String(fromResult || fromAction || '')
  }

  // Render the outcome of an apply into the card, and retire the button on a
  // terminal result (done / parked / refused) so it can't be double-fired. An
  // `invalid` / transport error leaves the button live to retry.
  function renderStewardResult(resultEl, btn, r, j) {
    if (!resultEl) return
    const status = j && j.status
    if (r.ok && status === 'done') {
      const res = (j && j.result) || {}
      if (res.kind === 'create_agent' || res.kind === 'edit_agent') {
        resultEl.className = 'me-steward-result ok'
        const label = (res.agent && (res.agent.label || res.agent.id)) || ''
        resultEl.textContent =
          res.kind === 'create_agent' ? t('meStewardCreated', label) : t('meStewardEditedAgent', label)
        btn.remove()
        loadMyOwnAgents() // the new/changed helper shows up below
      } else if (res.kind === 'edit_workflow') {
        renderStewardWorkflowEdit(resultEl, res.edit)
        btn.remove()
      } else {
        resultEl.className = 'me-steward-result ok'
        resultEl.textContent = t('meStewardDone')
        btn.remove()
      }
      return
    }
    if (status === 'pending_approval') {
      resultEl.className = 'me-steward-result pending'
      resultEl.innerHTML =
        `${escape(t('meStewardPending'))} ` +
        `<button type="button" class="me-secondary-btn me-steward-goto-inbox">${escape(t('meStewardGoInbox'))}</button>`
      btn.remove()
      loadMyInbox() // refresh the inbox badge so the parked item is visible
      return
    }
    if (status === 'needs_approval') {
      resultEl.className = 'me-steward-result pending'
      resultEl.textContent = t('meStewardNeedsApproval')
      btn.remove()
      return
    }
    if (status === 'refused') {
      resultEl.className = 'me-steward-result error'
      resultEl.textContent = (j && j.reason) || t('meStewardForbiddenNote')
      btn.remove()
      return
    }
    // `invalid` (HTTP 400) or any {error}/{message} failure — keep the button live.
    resultEl.className = 'me-steward-result error'
    resultEl.textContent =
      (status === 'invalid' && j && j.reason) || (j && (j.error || j.message)) || t('meOpFailedHttp', r.status)
    btn.disabled = false
    btn.textContent =
      stewardActions[Number(btn.dataset.idx)] &&
      (stewardActions[Number(btn.dataset.idx)].tier === 'dangerous' ||
        stewardActions[Number(btn.dataset.idx)].tier === 'cross_hub')
        ? t('meStewardSubmitApproval')
        : t('meStewardApply')
  }

  // An `edit_workflow` outcome reuses the WFEDIT row diff. A locally-safe edit
  // can still come back `ok === false` (the assistant failed / boundary locked) —
  // an honest outcome, surfaced with the reason + any violations.
  function renderStewardWorkflowEdit(resultEl, edit) {
    if (!edit) {
      resultEl.className = 'me-steward-result ok'
      resultEl.textContent = t('meStewardDone')
      return
    }
    if (edit.ok === false) {
      resultEl.className = 'me-steward-result error'
      let html = escape(String(edit.message || edit.detail || t('meWfErrAssistantFailed')))
      const violations = Array.isArray(edit.violations)
        ? edit.violations.map((v) => (v && (v.detail || v.kind)) || '').filter(Boolean)
        : []
      if (violations.length) html += '<ul>' + violations.map((v) => `<li>${escape(v)}</li>`).join('') + '</ul>'
      resultEl.innerHTML = html
      return
    }
    resultEl.className = 'me-steward-result ok'
    const applied = edit.applied === 'published' ? t('meWfEditPublished') : t('meWfEditDraftSaved')
    let html = `<div>${escape(t('meStewardWorkflowEdited', applied, edit.explanation || ''))}</div>`
    if (Array.isArray(edit.diff) && edit.diff.some((l) => l && (l.kind === 'add' || l.kind === 'del'))) {
      html += `<div class="me-wf-diff-rows">${renderDiffRows(edit.diff)}</div>`
    }
    resultEl.innerHTML = html
  }

  // Scroll the member to the inbox panel (same home tab) + refresh it, so a
  // parked steward action is one click from the second confirmation.
  function gotoMyInbox() {
    if (window.Gotong && typeof window.Gotong.gotoTab === 'function') window.Gotong.gotoTab('home')
    const inbox = document.querySelector('.me-inbox')
    if (inbox && inbox.scrollIntoView) inbox.scrollIntoView({ behavior: 'smooth', block: 'start' })
    loadMyInbox()
  }

  // Upload a file-type field's selected file to /api/me/uploads and stash the
  // resulting file_ref block into `payload[key]`. Returns false (with a status
  // message set) when a required file is missing or the upload fails, so the
  // caller aborts the dispatch. Mirrors the admin wf-start file contract.
  async function collectFileField(el, key, payload, status) {
    const files = el.files
    const label = el.closest('label')
    const statusEl = label ? label.querySelector('[data-upload-status]') : null
    const setUpload = (cls, text) => {
      if (!statusEl) return
      statusEl.className = `me-upload-status${cls ? ` ${cls}` : ''}`
      statusEl.textContent = text
    }
    if (!files || files.length === 0) {
      if (el.hasAttribute('required')) {
        status.className = 'me-status error'
        status.textContent = t('meUploadSelectFile', key)
        return false
      }
      return true // optional + empty → leave the field unset
    }
    const file = files[0]
    try {
      setUpload('', t('meUploading'))
      const ref = await uploadMyFile(file)
      setUpload('ok', t('meUploaded', file.name, formatBytes(ref.size)))
      payload[key] = { type: 'file_ref', artifactId: ref.artifactId, mime: ref.mime }
      return true
    } catch (err) {
      setUpload('error', t('meUploadFailed', err?.message || err))
      status.className = 'me-status error'
      status.textContent = t('meUploadFailedFile', err?.message || err)
      return false
    }
  }

  // POST one File to /api/me/uploads (scoped to me/<userId> server-side) →
  // { artifactId, mime, size }. Mirrors admin uploadOneFile but on the member
  // route: don't set content-type explicitly so the browser fills it from
  // File.type (the server reads ?mime first, then the header).
  async function uploadMyFile(file) {
    const params = new URLSearchParams()
    params.set('filename', file.name)
    if (file.type) params.set('mime', file.type)
    const r = await fetch(`/api/me/uploads?${params.toString()}`, {
      method: 'POST',
      credentials: 'same-origin',
      body: file,
    })
    if (!r.ok) {
      let msg = `HTTP ${r.status}`
      try { const j = await r.json(); if (j?.error) msg = j.error } catch { /* keep HTTP msg */ }
      throw new Error(msg)
    }
    return r.json()
  }

  // ease-of-use RT-M2 — recent-runs live polling. A member's run table is a
  // passive view, so while a run is still 'running' we re-poll the SAME
  // /api/me/runs list (zero backend change — the runner persists run state after
  // every step, so each fetch returns a more-complete picture) and update the
  // table in place. Two honest bounds keep it gentle: (1) the list-level status
  // can't tell "actively running" from "parked on a human" (a parked run keeps
  // disk status 'running'), so instead of polling forever we cap the total
  // window and back the interval off as it runs; (2) polling pauses when the
  // table is off-screen (another tab). A generation counter voids in-flight
  // polls when the member refreshes, navigates, or the language toggles.
  const WF_MY_RUNS_POLL_BASE_MS = 4000
  const WF_MY_RUNS_POLL_MAX_MS = 20000
  const WF_MY_RUNS_POLL_CAP_MS = 120000
  const myRunsPoll = { timer: null, gen: 0, startMs: 0 }

  function myRunsActive(runs) {
    return runs.some((r) => r && r.status === 'running')
  }
  function setMyRunsLive(on) {
    const el = document.getElementById('me-runs-live')
    if (!el) return
    el.hidden = !on
    if (on) el.textContent = t('workflowRunLive')
  }
  function stopMyRunsPoll() {
    myRunsPoll.gen += 1
    if (myRunsPoll.timer) { clearTimeout(myRunsPoll.timer); myRunsPoll.timer = null }
    setMyRunsLive(false)
  }
  // Shared row template, used by both the flash-load and the quiet poll refresh
  // so the rendered markup stays identical across the two paths.
  function myRunsRowsHtml(runs) {
    return runs
      .map(
        (run) => `
            <tr>
              <td>${escape(run.workflowId || '?')}</td>
              <td>${renderRunStatus(run.status)}</td>
              <td>${escape(formatTs(run.startedAt))}</td>
              <td>${run.endedAt ? escape(formatTs(run.endedAt)) : `<span class="me-meta">${t('meInProgress')}</span>`}</td>
            </tr>${renderRunFailure(run)}`,
      )
      .join('')
  }
  // Decide whether to keep polling. Stops when nothing is running, the table is
  // hidden (another tab) or gone, or the bounded window elapsed — the time cap
  // is the honest stop for a run parked on a human that never leaves 'running'.
  function scheduleMyRunsPoll(runs, gen) {
    if (gen !== myRunsPoll.gen) return
    if (myRunsPoll.timer) { clearTimeout(myRunsPoll.timer); myRunsPoll.timer = null }
    const tbody = document.getElementById('me-runs-tbody')
    const elapsed = Date.now() - myRunsPoll.startMs
    if (!myRunsActive(runs) || !tbody || tbody.offsetParent === null || elapsed >= WF_MY_RUNS_POLL_CAP_MS) {
      setMyRunsLive(false)
      return
    }
    setMyRunsLive(true)
    // back the interval off the longer it runs, so a long-lived run isn't hammered
    const delay = Math.min(WF_MY_RUNS_POLL_BASE_MS + elapsed / 4, WF_MY_RUNS_POLL_MAX_MS)
    myRunsPoll.timer = setTimeout(() => refreshMyRunsQuiet(gen), delay)
  }
  // Re-render the table from a fresh fetch WITHOUT the loading flash, then
  // re-arm. Used by the poll tick and by a return-to-home tab change (the panel
  // isn't re-rendered on tab switch, so loadMyRuns doesn't re-run on its own).
  async function refreshMyRunsQuiet(gen) {
    if (gen !== myRunsPoll.gen) return
    const tbody = document.getElementById('me-runs-tbody')
    if (!tbody) { setMyRunsLive(false); return }
    try {
      const r = await fetch('/api/me/runs')
      if (gen !== myRunsPoll.gen) return
      if (!r.ok) { setMyRunsLive(false); return } // quiet stop on transient error
      const j = await r.json()
      if (gen !== myRunsPoll.gen) return
      const runs = Array.isArray(j?.runs) ? j.runs : []
      tbody.innerHTML = runs.length === 0
        ? `<tr><td colspan="4" class="me-meta">${t('meNoRuns')}</td></tr>`
        : myRunsRowsHtml(runs)
      scheduleMyRunsPoll(runs, gen)
    } catch {
      if (gen !== myRunsPoll.gen) return
      setMyRunsLive(false) // quiet stop; manual refresh / new dispatch re-arms
    }
  }
  // On returning to the home tab, re-arm the poll (renderHome doesn't re-run on
  // a tab switch). Quiet — no loading flash — so a finished run just settles in.
  function armMyRunsPollOnReturn() {
    if (!SIGNED_IN) return
    const tbody = document.getElementById('me-runs-tbody')
    if (!tbody || tbody.offsetParent === null) return
    stopMyRunsPoll()
    myRunsPoll.startMs = Date.now()
    refreshMyRunsQuiet(myRunsPoll.gen)
  }

  // Member recent runs (Phase 19 P1-M2). Lists the caller's own workflow runs,
  // newest first — server-scoped, so a member never sees another user's runs.
  async function loadMyRuns() {
    const tbody = document.getElementById('me-runs-tbody')
    if (!tbody) return
    stopMyRunsPoll()
    const gen = myRunsPoll.gen
    myRunsPoll.startMs = Date.now()
    tbody.innerHTML = `<tr><td colspan="4" class="me-meta">${t('meLoading')}</td></tr>`
    try {
      const r = await fetch('/api/me/runs')
      if (gen !== myRunsPoll.gen) return
      if (!r.ok) {
        tbody.innerHTML = `<tr><td colspan="4" class="me-meta">${t('meLoadFailedHttp', r.status)}</td></tr>`
        return
      }
      const j = await r.json()
      if (gen !== myRunsPoll.gen) return
      const runs = Array.isArray(j?.runs) ? j.runs : []
      if (runs.length === 0) {
        tbody.innerHTML = `<tr><td colspan="4" class="me-meta">${t('meNoRuns')}</td></tr>`
        return
      }
      tbody.innerHTML = myRunsRowsHtml(runs)
      scheduleMyRunsPoll(runs, gen)
    } catch (err) {
      if (gen !== myRunsPoll.gen) return
      tbody.innerHTML = `<tr><td colspan="4" class="me-meta">${escape(t('meLoadFailedErr', err?.message || String(err)))}</td></tr>`
    }
  }

  // ease-of-use ❶-M2 — when a run FAILED, turn its (host-scrubbed) error into a
  // plain-language reason + an actionable fix, reusing the SAME describeError
  // classifier the quick-chat uses (③TC) so the member never reads a raw stack.
  // Rendered as a second row spanning all columns, only for failed runs that
  // carry an error. When the cause is key/quota-related, append a「去补 key」
  // button that jumps to the member's BYO-key panel — delegated via
  // data-me-runs-fix-key because #me-runs-tbody is rebuilt on every refresh.
  function renderRunFailure(run) {
    if (run.status !== 'failed' || !run.error) return ''
    const d = window.Gotong.describeError(run.error)
    const fix = d.fix ? ` <span class="me-run-reason-fix">${escape(d.fix)}</span>` : ''
    const keyBtn = d.fixIsKey
      ? ` <button type="button" class="me-chat-fix-btn" data-me-runs-fix-key>${escape(t('meChatGoAddKey'))}</button>`
      : ''
    const raw = `<details class="me-run-reason-raw"><summary>${escape(t('workflowRunErrorRaw'))}</summary><pre>${escape(String(run.error))}</pre></details>`
    return `
      <tr class="me-run-reason-row">
        <td colspan="4">
          <span class="me-run-reason-label">${escape(t('meRunFailReason'))}</span>
          <span class="me-run-reason-text">${escape(d.text)}</span>${fix}${keyBtn}
          ${raw}
        </td>
      </tr>`
  }

  // Delegated click for the recent-runs table: the only interactive element a
  // run row carries is the「去补 key」fix button (renderRunFailure above), which
  // reveals the member's BYO-key panel — same destination as the quick-chat fix.
  function onRunsClick(ev) {
    if (ev.target.closest && ev.target.closest('[data-me-runs-fix-key]')) revealMyKeyPanel()
  }

  // Map a RunStatus to a coloured pill. Falls back to the raw status string so a
  // future status value still renders (just without a dedicated colour). Labels
  // are read through the translator so they follow the active language.
  const ME_RUN_STATUS_KEYS = {
    running: 'meRunStatusRunning', done: 'meRunStatusDone', failed: 'meRunStatusFailed',
    cancelled: 'meRunStatusCancelled', suspended: 'meRunStatusSuspended',
  }
  function renderRunStatus(status) {
    const s = status || 'unknown'
    const key = ME_RUN_STATUS_KEYS[s]
    const label = key ? t(key) : s
    return `<span class="me-run-status me-run-${escape(s)}">${escape(label)}</span>`
  }

  // Member task inbox (Phase 16). Lists the caller's pending human-in-the-loop
  // steps; resolving one POSTs the decision and the parked workflow resumes.
  async function loadMyInbox() {
    const list = document.getElementById('me-inbox-list')
    const count = document.getElementById('me-inbox-count')
    if (!list) return
    list.innerHTML = `<p class="me-meta">${t('meLoading')}</p>`
    try {
      const r = await fetch('/api/me/inbox')
      if (!r.ok) {
        list.innerHTML = `<p class="me-meta">${t('meLoadFailedHttp', r.status)}</p>`
        if (count) count.textContent = ''
        return
      }
      const j = await r.json()
      const items = Array.isArray(j?.items) ? j.items : []
      if (count) count.textContent = items.length ? String(items.length) : ''
      if (items.length === 0) {
        list.innerHTML = `<p class="me-meta">${t('meInboxEmpty')}</p>`
        return
      }
      list.innerHTML = items.map(renderInboxItem).join('')
    } catch (err) {
      list.innerHTML = `<p class="me-meta">${escape(t('meLoadFailedErr', err?.message || String(err)))}</p>`
    }
  }

  // Render one pending item with controls keyed to its kind. The decision shape
  // is validated server-side against the item's kind; `data-*` carry the ids.
  function renderInboxItem(item) {
    const id = escape(item.itemId || '')
    const heading = item.title ? `<strong>${escape(item.title)}</strong>` : ''
    const prompt = `<p class="me-inbox-prompt">${escape(item.prompt || '')}</p>`
    // inbox-gov M2 — if this was handed off, show the context the delegator left.
    const handoff = item.handoffNote
      ? `<p class="me-inbox-handoff">${t('meInboxHandoff', escape(item.handoffNote))}</p>`
      : ''
    let controls = ''
    if (item.kind === 'approval') {
      // inbox-gov M3 — three outcomes. The comment is optional for approve /
      // reject but REQUIRED for "request changes", validated both
      // client- and server-side.
      controls = `
        <div class="me-inbox-approval">
          <textarea data-inbox-approval-comment rows="2" placeholder="${escape(t('meInboxCommentPlaceholder'))}"></textarea>
          <div class="me-inbox-actions">
            <button type="button" class="me-primary-btn" data-inbox-approve="${id}">${t('meInboxApprove')}</button>
            <button type="button" class="me-secondary-btn" data-inbox-changes="${id}">${t('meInboxRequestChanges')}</button>
            <button type="button" class="me-secondary-btn" data-inbox-reject="${id}">${t('meInboxReject')}</button>
          </div>
        </div>`
    } else if (item.kind === 'choice') {
      const opts = Array.isArray(item.options) ? item.options : []
      controls = `<div class="me-inbox-actions">${opts
        .map(
          (o) =>
            `<button type="button" class="me-secondary-btn" data-inbox-choice="${id}" data-value="${escape(o.value)}">${escape(o.label || o.value)}</button>`,
        )
        .join('')}</div>`
    } else if (item.kind === 'edit') {
      const ef = item.editField || {}
      const def = escape(ef.defaultValue || '')
      const ph = escape(ef.placeholder || '')
      const control = ef.multiline
        ? `<textarea data-inbox-edit-field rows="4" placeholder="${ph}">${def}</textarea>`
        : `<input type="text" data-inbox-edit-field placeholder="${ph}" value="${def}">`
      controls = `<div class="me-inbox-edit">${control}<button type="button" class="me-primary-btn" data-inbox-edit="${id}">${t('meInboxSubmit')}</button></div>`
    }
    // inbox-gov M2 — a pending item can be handed off to another member by
    // email (a toggle keeps the form out of the way until needed). 只能本人决定的项
    // (服务端标了 nonDelegable)不显示这个入口——接口对它也会拒绝。
    const delegate = item.nonDelegable === true ? '' : `
      <div class="me-inbox-delegate">
        <button type="button" class="me-link-btn" data-inbox-delegate-toggle="${id}">${t('meInboxDelegateToggle')}</button>
        <div class="me-inbox-delegate-form" data-inbox-delegate-form hidden>
          <input type="email" data-inbox-delegate-email placeholder="${escape(t('meInboxDelegateEmail'))}" autocomplete="off">
          <input type="text" data-inbox-delegate-note placeholder="${escape(t('meInboxDelegateNote'))}">
          <button type="button" class="me-secondary-btn" data-inbox-delegate-submit="${id}">${t('meInboxDelegateConfirm')}</button>
        </div>
      </div>`
    return `
      <div class="me-inbox-item" data-inbox-item="${id}">
        ${heading}${handoff}${prompt}${controls}${delegate}
        <div class="me-status" data-inbox-status></div>
      </div>`
  }

  function onInboxClick(ev) {
    const t = ev.target
    if (!t || !t.getAttribute) return
    // inbox-gov M3 — approval comment (shared by approve / reject / changes).
    const approvalComment = (id) => {
      const item = t.closest('.me-inbox-item')
      const field = item ? item.querySelector('[data-inbox-approval-comment]') : null
      return field ? field.value.trim() : ''
    }
    const approve = t.getAttribute('data-inbox-approve')
    if (approve) {
      const c = approvalComment(approve)
      const d = { kind: 'approval', approved: true }
      if (c) d.comment = c
      return resolveInbox(approve, d, t)
    }
    const reject = t.getAttribute('data-inbox-reject')
    if (reject) {
      const c = approvalComment(reject)
      const d = { kind: 'approval', approved: false }
      if (c) d.comment = c
      return resolveInbox(reject, d, t)
    }
    const changes = t.getAttribute('data-inbox-changes')
    if (changes) {
      const c = approvalComment(changes)
      if (!c) {
        const item = t.closest('.me-inbox-item')
        const statusEl = item ? item.querySelector('[data-inbox-status]') : null
        if (statusEl) { statusEl.className = 'me-status error'; statusEl.textContent = window.Gotong.t.meInboxChangesNeedComment }
        return
      }
      return resolveInbox(changes, { kind: 'approval', approved: false, changesRequested: true, comment: c }, t)
    }
    const choice = t.getAttribute('data-inbox-choice')
    if (choice) {
      return resolveInbox(choice, { kind: 'choice', value: t.getAttribute('data-value') || '' }, t)
    }
    const edit = t.getAttribute('data-inbox-edit')
    if (edit) {
      const item = t.closest('.me-inbox-item')
      const field = item ? item.querySelector('[data-inbox-edit-field]') : null
      return resolveInbox(edit, { kind: 'edit', value: field ? field.value : '' }, t)
    }
    // inbox-gov M2 — toggle the delegate form, or submit a handoff.
    const delegToggle = t.getAttribute('data-inbox-delegate-toggle')
    if (delegToggle) {
      const item = t.closest('.me-inbox-item')
      const form = item ? item.querySelector('[data-inbox-delegate-form]') : null
      if (form) form.hidden = !form.hidden
      return
    }
    const delegSubmit = t.getAttribute('data-inbox-delegate-submit')
    if (delegSubmit) {
      const item = t.closest('.me-inbox-item')
      const emailEl = item ? item.querySelector('[data-inbox-delegate-email]') : null
      const noteEl = item ? item.querySelector('[data-inbox-delegate-note]') : null
      return delegateInbox(delegSubmit, emailEl ? emailEl.value : '', noteEl ? noteEl.value : '', t)
    }
  }

  async function resolveInbox(itemId, decision, fromEl) {
    const itemEl = fromEl && fromEl.closest ? fromEl.closest('.me-inbox-item') : null
    const statusEl = itemEl ? itemEl.querySelector('[data-inbox-status]') : null
    const setButtons = (disabled) => {
      if (itemEl) itemEl.querySelectorAll('button').forEach((b) => { b.disabled = disabled })
    }
    if (statusEl) { statusEl.className = 'me-status'; statusEl.textContent = t('meSubmitting') }
    setButtons(true) // guard against a double-submit while in flight
    try {
      const r = await fetch(`/api/me/inbox/${encodeURIComponent(itemId)}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision }),
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) {
        if (statusEl) { statusEl.className = 'me-status error'; statusEl.textContent = j?.error || t('meInboxProcessFailedHttp', r.status) }
        setButtons(false)
        return
      }
      // Resolved — refresh the list (updates count + empty state).
      await loadMyInbox()
    } catch (err) {
      if (statusEl) { statusEl.className = 'me-status error'; statusEl.textContent = t('meInboxProcessFailedErr', err?.message || err) }
      setButtons(false)
    }
  }

  // inbox-gov M2 — hand a pending item off to another member by email. On
  // success the item leaves the caller's list (re-fetched), landing in the
  // target's inbox with the note as its handoff context.
  async function delegateInbox(itemId, toEmail, note, fromEl) {
    const itemEl = fromEl && fromEl.closest ? fromEl.closest('.me-inbox-item') : null
    const statusEl = itemEl ? itemEl.querySelector('[data-inbox-status]') : null
    const email = (toEmail || '').trim()
    if (!email) {
      if (statusEl) { statusEl.className = 'me-status error'; statusEl.textContent = t('meInboxNeedEmail') }
      return
    }
    const setButtons = (disabled) => {
      if (itemEl) itemEl.querySelectorAll('button').forEach((b) => { b.disabled = disabled })
    }
    if (statusEl) { statusEl.className = 'me-status'; statusEl.textContent = t('meInboxDelegating') }
    setButtons(true)
    try {
      const body = { toEmail: email }
      const trimmedNote = (note || '').trim()
      if (trimmedNote) body.note = trimmedNote
      const r = await fetch(`/api/me/inbox/${encodeURIComponent(itemId)}/delegate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) {
        if (statusEl) { statusEl.className = 'me-status error'; statusEl.textContent = j?.error || t('meInboxDelegateFailedHttp', r.status) }
        setButtons(false)
        return
      }
      // Handed off — it's no longer mine; refresh updates count + empty state.
      await loadMyInbox()
    } catch (err) {
      if (statusEl) { statusEl.className = 'me-status error'; statusEl.textContent = t('meInboxDelegateFailedErr', err?.message || err) }
      setButtons(false)
    }
  }

  async function loadMyReports() {
    const tbody = document.getElementById('me-reports-tbody')
    if (!tbody) return
    tbody.innerHTML = `<tr><td colspan="4" class="me-meta">${t('meLoading')}</td></tr>`
    try {
      const r = await fetch('/api/me/growth-reports')
      if (!r.ok) {
        tbody.innerHTML = `<tr><td colspan="4" class="me-meta">${t('meLoadFailedHttp', r.status)}</td></tr>`
        return
      }
      const j = await r.json()
      const reports = Array.isArray(j?.reports) ? j.reports : []
      if (reports.length === 0) {
        tbody.innerHTML = `<tr><td colspan="4" class="me-meta">${t('meNoReports')}</td></tr>`
        return
      }
      tbody.innerHTML = reports
        .map(
          (r) => `
            <tr>
              <td>${escape(r.filename || r.path || '?')}</td>
              <td>${formatBytes(r.size)}</td>
              <td>${escape(formatTs(r.modifiedAt || r.createdAt))}</td>
              <td><a href="/api/me/growth-reports/download?path=${encodeURIComponent(r.path || '')}" download>${t('meDownload')}</a></td>
            </tr>`,
        )
        .join('')
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="4" class="me-meta">${escape(t('meLoadFailedErr', err?.message || String(err)))}</td></tr>`
    }
  }

  // Member agent directory (Phase 19 P1-M3). Shows the sanitized "my AI helpers"
  // list — capabilities + online state only; the host already stripped prompts /
  // keys / model config, so nothing sensitive reaches the client.
  async function loadMyAgents() {
    const list = document.getElementById('me-agents-list')
    if (!list) return
    list.innerHTML = `<p class="me-meta">${t('meLoading')}</p>`
    try {
      const r = await fetch('/api/me/agents')
      if (!r.ok) {
        list.innerHTML = `<p class="me-meta">${t('meLoadFailedHttp', r.status)}</p>`
        return
      }
      const j = await r.json()
      const agents = Array.isArray(j?.agents) ? j.agents : []
      if (agents.length === 0) {
        list.innerHTML = `<p class="me-meta">${t('meNoAgents')}</p>`
        return
      }
      list.innerHTML = agents.map(renderAgentCard).join('')
    } catch (err) {
      list.innerHTML = `<p class="me-meta">${escape(t('meLoadFailedErr', err?.message || String(err)))}</p>`
    }
  }

  function renderAgentCard(a) {
    const caps = Array.isArray(a.capabilities) ? a.capabilities : []
    const capChips = caps.length
      ? caps.map((c) => `<span class="me-cap-chip">${escape(c)}</span>`).join('')
      : `<span class="me-meta">${t('meNone')}</span>`
    const desc = a.description ? `<p class="me-meta">${escape(a.description)}</p>` : ''
    const dotCls = a.online ? 'me-agent-online' : 'me-agent-offline'
    const onlineLabel = a.online ? t('meOnline') : t('meOffline')
    // v5 D-M4 — read-only "this helper wakes itself on a cadence" badge.
    const heartbeatBadge = a.heartbeat?.enabled
      ? `<span class="me-heartbeat-badge" title="${escape(t('meHeartbeatTitle'))}">${t('meHeartbeatBadge')}</span>`
      : ''
    return `
      <div class="me-agent-card">
        <div class="me-agent-head">
          <span class="me-agent-dot ${dotCls}" title="${onlineLabel}"></span>
          <strong>${escape(a.label || a.id)}</strong>
          ${heartbeatBadge}
        </div>
        ${desc}
        <div class="me-agent-caps">${capChips}</div>
      </div>`
  }

  // ---- My own agents (v5 A-M2) -----------------------------------------
  // A member builds + manages helpers they OWN. The server forces ownership
  // and composes the id from the session user, so the client just collects a
  // friendly form and renders the owned list with edit / delete.
  let myOwnAgents = []

  async function loadMyOwnAgents() {
    const list = document.getElementById('me-own-agents-list')
    if (!list) return
    await populateProviderSelect()
    list.innerHTML = `<p class="me-meta">${t('meLoading')}</p>`
    try {
      const r = await fetch('/api/me/agents/owned')
      if (!r.ok) {
        list.innerHTML = `<p class="me-meta">${t('meLoadFailedHttp', r.status)}</p>`
        return
      }
      const j = await r.json()
      myOwnAgents = Array.isArray(j?.agents) ? j.agents : []
      if (myOwnAgents.length === 0) {
        list.innerHTML = `<p class="me-meta">${t('meNoOwnAgents')}</p>`
        return
      }
      list.innerHTML = myOwnAgents.map(renderOwnAgentCard).join('')
    } catch (err) {
      list.innerHTML = `<p class="me-meta">${escape(t('meLoadFailedErr', err?.message || String(err)))}</p>`
    }
  }

  async function populateProviderSelect() {
    const sel = document.getElementById('me-own-provider')
    if (!sel || sel.dataset.loaded === '1') return
    try {
      const r = await fetch('/api/me/agents/providers')
      const j = await r.json().catch(() => ({}))
      const providers = Array.isArray(j?.providers) ? j.providers : []
      if (providers.length === 0) {
        // Never normally hit — 'mock' is always available — but if it is, point
        // at the BYO-key panel below (in personal mode you ARE the admin).
        sel.innerHTML = `<option value="">${escape(t('meNoModels'))}</option>`
        return
      }
      sel.innerHTML = providers.map((p) => `<option value="${escape(p)}">${escape(p)}</option>`).join('')
      sel.dataset.loaded = '1'
    } catch { /* leave empty; submit will surface the server error */ }
  }

  // After a BYO key is added/removed the provider picker must re-derive — a new
  // key lights up its provider (anthropic/openai); a removed one may drop it.
  async function refreshProviderSelect() {
    const sel = document.getElementById('me-own-provider')
    if (sel) sel.dataset.loaded = ''
    await populateProviderSelect()
  }

  function renderOwnAgentCard(a) {
    const caps = Array.isArray(a.capabilities) ? a.capabilities : []
    const capChips = caps.length
      ? caps.map((c) => `<span class="me-cap-chip">${escape(c)}</span>`).join('')
      : `<span class="me-meta">${t('meNone')}</span>`
    const dotCls = a.online ? 'me-agent-online' : 'me-agent-offline'
    const onlineLabel = a.online ? t('meOnline') : t('meOffline')
    const model = a.model ? ` · ${escape(a.model)}` : ''
    return `
      <div class="me-agent-card" data-own-id="${escape(a.id)}">
        <div class="me-agent-head">
          <span class="me-agent-dot ${dotCls}" title="${escape(onlineLabel)}"></span>
          <strong>${escape(a.label || a.id)}</strong>
          <span class="me-meta">${escape(a.provider || '')}${model}</span>
        </div>
        <div class="me-agent-caps">${capChips}</div>
        <div class="me-own-agent-row-actions">
          <button type="button" class="me-secondary-btn" data-own-chat="${escape(a.id)}">${t('meTryChat')}</button>
          <button type="button" class="me-secondary-btn" data-own-edit="${escape(a.id)}">${t('meEdit')}</button>
          <button type="button" class="me-secondary-btn" data-own-grants="${escape(a.id)}">${t('meManageAccess')}</button>
          <button type="button" class="me-secondary-btn me-danger-btn" data-own-delete="${escape(a.id)}">${t('meDelete')}</button>
        </div>
        <div class="me-chat-wrap" data-chat-wrap="${escape(a.id)}" hidden></div>
        <div class="me-grants-wrap" data-grants-wrap="${escape(a.id)}" hidden></div>
      </div>`
  }

  // ②TC-ME — the inline quick-chat box rendered into a card's me-chat-wrap on
  // first open. Mirror of the admin post-create quick-chat: hint + message box +
  // send + status + reply pane.
  function chatBoxHtml(agentId) {
    const id = escape(agentId)
    return `
      <p class="me-meta">${t('quickChatHint')}</p>
      <textarea data-chat-input="${id}" rows="2" placeholder="${escape(t('quickChatInputLabel'))}"></textarea>
      <button type="button" class="me-primary-btn" data-chat-send="${id}">${t('quickChatSend')}</button>
      <p class="me-status" data-chat-status="${id}"></p>
      <pre class="me-chat-reply" data-chat-reply="${id}" hidden></pre>
      <div class="me-chat-next" data-chat-next="${id}" hidden></div>`
  }

  // Open (rendering once) the quick-chat box for a specific card — used right
  // after CREATE so the zero-friction "say something to your new assistant"
  // moment needs no extra click.
  function openChatForAgent(agentId) {
    const list = document.getElementById('me-own-agents-list')
    if (!list) return
    const card = Array.from(list.querySelectorAll('.me-agent-card')).find(
      (c) => c.getAttribute('data-own-id') === agentId,
    )
    if (!card) return
    const wrap = card.querySelector('[data-chat-wrap]')
    if (!wrap) return
    if (!wrap.dataset.rendered) { wrap.innerHTML = chatBoxHtml(agentId); wrap.dataset.rendered = '1' }
    wrap.hidden = false
    const toggle = card.querySelector('[data-own-chat]')
    if (toggle) toggle.textContent = t('meChatClose')
    card.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
    wrap.querySelector('[data-chat-input]')?.focus?.()
  }

  // Send one message to an owned agent and render its reply inline. Reuses the
  // wait:true dispatch the admin quick-chat uses, via the member route
  // POST /api/me/agents/:id/chat. On any failure the raw error is folded to
  // plain words + a fix through the SAME classifier (③TC describeError).
  async function sendOwnAgentChat(agentId, card, btn) {
    if (!card) return
    const input = card.querySelector('[data-chat-input]')
    const statusEl = card.querySelector('[data-chat-status]')
    const replyEl = card.querySelector('[data-chat-reply]')
    const nextEl = card.querySelector('[data-chat-next]')
    if (!input || !statusEl) return
    const prompt = String(input.value || '').trim()
    if (!prompt) {
      statusEl.className = 'me-status error'
      statusEl.textContent = t('quickChatNeedMsg')
      return
    }
    const prevLabel = btn ? btn.textContent : ''
    if (btn) { btn.disabled = true; btn.textContent = t('quickChatSending') }
    statusEl.className = 'me-status'
    statusEl.textContent = t('quickChatSending')
    if (replyEl) { replyEl.hidden = true; replyEl.textContent = '' }
    // ②TC-NEXT-ME — drop any prior next-step card before the new send; it only
    // reappears if THIS attempt succeeds (replaceChildren clears the buttons).
    if (nextEl) { nextEl.hidden = true; nextEl.replaceChildren() }
    try {
      const r = await fetch(`/api/me/agents/${encodeURIComponent(agentId)}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // NA-M6b: stream=true asks for NDJSON (live typing). Pre-stream errors
        // (rate-limit / 404 / 503) still arrive as plain JSON — both handled.
        body: JSON.stringify({ prompt, stream: true }),
      })
      let j
      if ((r.headers.get('content-type') || '').includes('application/x-ndjson') && r.body) {
        // Typing preview: paint raw chunk text into the reply pane as it
        // arrives. The terminal result line REPLACES it wholesale — a
        // tool-using agent's LAST round is the reply; chunks are preview only.
        j = await readNdjsonStream(r, (raw) => {
          if (replyEl) { replyEl.textContent = raw; replyEl.hidden = false }
        })
        if (!j) {
          if (replyEl) { replyEl.hidden = true; replyEl.textContent = '' }
          statusEl.className = 'me-status error'
          statusEl.textContent = t('meChatStreamBroken')
          return
        }
      } else {
        j = await r.json().catch(() => ({}))
      }
      if (!r.ok || (j && j.ok === false)) {
        // 429 / 503 / 504 / 4xx — or a stream whose terminal line carried the
        // failure (timeout / refused dispatch). Fold the server error to plain
        // words + a fix (one-click jump to the key panel on key/quota, ③TC-ME).
        if (replyEl) { replyEl.hidden = true; replyEl.textContent = '' }
        setChatFailure(statusEl, window.Gotong.describeError(j?.error || `HTTP ${r.status}`), 'quickChatFailed')
        return
      }
      renderMeChatReply(j?.result, statusEl, replyEl, nextEl)
    } catch (err) {
      setChatFailure(statusEl, window.Gotong.describeError(err?.message || String(err)), 'quickChatFailed')
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = prevLabel || t('quickChatSend') }
    }
  }

  // Render the dispatch result into the card's status + reply pane. Verbatim
  // logic of the admin renderQuickChatReply: an LlmAgent that hit a provider
  // error returns kind:'ok' with output.stopReason==='error' and the raw text
  // in output.text — rendering that green would read as if the agent answered,
  // so it's treated as a failure and folded through describeError too (③TC).
  function renderMeChatReply(result, statusEl, replyEl, nextEl) {
    if (!statusEl) return
    if (!result) {
      statusEl.className = 'me-status error'
      statusEl.textContent = t('quickChatNoResult')
      return
    }
    const out = result.output
    const errored = result.kind !== 'ok' || (out && out.stopReason === 'error')
    if (!errored) {
      const text = out && typeof out.text === 'string' ? out.text : JSON.stringify(out ?? {}, null, 2)
      if (replyEl) { replyEl.textContent = text; replyEl.hidden = false }
      statusEl.className = 'me-status ok'
      statusEl.textContent = t('quickChatOk')
      // ②TC-NEXT-ME — the agent demonstrably works; surface the next real step
      // (run a workflow / 问管家) so the member isn't stranded at "it replied".
      renderChatNextSteps(nextEl)
      return
    }
    const raw = result.kind === 'ok'
      ? (out && typeof out.text === 'string' ? out.text : '')
      : (result.error || result.reason || result.kind || '')
    const d = window.Gotong.describeError(raw)
    if (replyEl) { replyEl.hidden = true; replyEl.textContent = '' }
    setChatFailure(statusEl, d, 'quickChatAgentFailed')
  }

  // ②TC-NEXT-ME — render the post-success "now do something real" card into the
  // card's next-step pane. Both targets live on THIS same home tab, so each button
  // just scrolls to + focuses the real element — no tab switch, no backend call.
  // "发起一个工作流" is offered ONLY when the member actually has runnable workflows
  // (__myWorkflows is the same array the picker is built from, so it never points at
  // an empty picker). "问管家" is always offered: the 管家 box is a permanent, visible
  // part of /me home, so the button always lands on a real element (whether the host
  // has the steward configured is the box's own concern, surfaced when used).
  // createElement + textContent throughout — no innerHTML, nothing to escape.
  function focusNextTarget(id) {
    const el = document.getElementById(id)
    if (!el) return
    el.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    el.focus?.({ preventScroll: true })
  }
  function renderChatNextSteps(nextEl) {
    if (!nextEl) return
    nextEl.replaceChildren()
    const lead = document.createElement('span')
    lead.className = 'me-chat-next-lead'
    lead.textContent = t('meChatNextLead')
    nextEl.append(lead)
    if (Array.isArray(__myWorkflows) && __myWorkflows.length > 0) {
      const wf = document.createElement('button')
      wf.type = 'button'
      wf.className = 'me-chat-next-btn'
      wf.textContent = t('meChatNextRunWf')
      wf.addEventListener('click', () => focusNextTarget('me-wf-select'))
      nextEl.append(' ', wf)
    }
    const steward = document.createElement('button')
    steward.type = 'button'
    steward.className = 'me-chat-next-btn'
    steward.textContent = t('meChatNextAskSteward')
    steward.addEventListener('click', () => focusNextTarget('me-steward-input'))
    nextEl.append(' ', steward)
    nextEl.hidden = false
  }

  // ease-of-use ③TC-ME — a member's first quick-chat most often fails because their
  // BYO key is missing / invalid / out of quota. The ③TC fix text already says "go
  // add a key", and the member's「我的 API 密钥」panel (with the 拿key向导) sits right
  // here on the same /me page — just under a different name ("我的 API 密钥" vs the
  // generic "API Key 管理" wording). So when the failure is key/quota-related, make the
  // fix a one-click jump instead of plain text the member has to hunt for. Whether a
  // failure is key-fixable is decided ONCE, by describeError's `fixIsKey` flag (③TC-ADMIN
  // hoisted it there so the admin quick-chat reads the same source) — this surface no
  // longer re-encodes the invalid_key/insufficient_quota code list.
  // Scroll to + open the member BYO-key panel and its key-acquisition guide so the
  // member can paste a key right away. preventScroll on focus so it doesn't fight
  // the smooth scroll.
  function revealMyKeyPanel() {
    document.getElementById('me-credentials')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
    const guide = document.getElementById('me-cred-guide')
    if (guide && 'open' in guide) guide.open = true
    document.getElementById('me-cred-provider')?.focus?.({ preventScroll: true })
  }
  // Render a quick-chat failure into the status line as plain words + fix, and — when
  // the cause is a key/quota problem — append a「去补 key」button that reveals the key
  // panel. textContent first (the friendly strings are static i18n, but keep it
  // text-safe), then a real button node appended; no innerHTML, nothing to escape.
  // A subsequent send resets statusEl.textContent, which drops the stale button.
  function setChatFailure(statusEl, d, msgKey) {
    if (!statusEl) return
    statusEl.className = 'me-status error'
    statusEl.textContent = t(msgKey, d.fix ? `${d.text} ${d.fix}` : d.text)
    if (d.fixIsKey) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'me-chat-fix-btn'
      btn.textContent = t('meChatGoAddKey')
      btn.addEventListener('click', revealMyKeyPanel)
      statusEl.append(' ', btn)
    }
  }

  function resetOwnForm() {
    const form = document.getElementById('me-own-agent-form')
    if (!form) return
    form.reset()
    document.getElementById('me-own-editing').value = ''
    document.getElementById('me-own-handle').disabled = false
    document.getElementById('me-own-submit').textContent = t('meCreateAgent')
    document.getElementById('me-own-cancel').hidden = true
    const status = document.getElementById('me-own-status')
    if (status) { status.textContent = ''; status.className = 'me-status' }
  }

  function enterEditMode(agent) {
    document.getElementById('me-own-editing').value = agent.id
    // id is immutable — show the handle (last segment) but lock it.
    const handle = String(agent.id).split('.').slice(2).join('.') || agent.id
    const hEl = document.getElementById('me-own-handle')
    hEl.value = handle
    hEl.disabled = true
    document.getElementById('me-own-label').value = agent.label || ''
    document.getElementById('me-own-caps').value = (agent.capabilities || []).join(', ')
    document.getElementById('me-own-provider').value = agent.provider || ''
    document.getElementById('me-own-model').value = agent.model || ''
    document.getElementById('me-own-system').value = agent.system || ''
    document.getElementById('me-own-submit').textContent = t('meSaveChanges')
    document.getElementById('me-own-cancel').hidden = false
    document.getElementById('me-own-agent-form')?.scrollIntoView?.({ behavior: 'smooth' })
  }

  function parseCaps(raw) {
    return String(raw || '')
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
  }

  async function submitOwnAgent(e) {
    e.preventDefault()
    const status = document.getElementById('me-own-status')
    status.className = 'me-status'
    status.textContent = t('meSubmitting')
    const editingId = document.getElementById('me-own-editing').value
    const body = {
      label: document.getElementById('me-own-label').value.trim(),
      capabilities: parseCaps(document.getElementById('me-own-caps').value),
      provider: document.getElementById('me-own-provider').value,
      model: document.getElementById('me-own-model').value.trim(),
      system: document.getElementById('me-own-system').value,
    }
    let url = '/api/me/agents'
    let method = 'POST'
    if (editingId) {
      url = `/api/me/agents/${encodeURIComponent(editingId)}`
      method = 'PUT'
    } else {
      body.id = document.getElementById('me-own-handle').value.trim()
    }
    try {
      const r = await fetch(url, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) {
        status.className = 'me-status error'
        status.textContent = t('meFailedColon', escape(j?.error || `HTTP ${r.status}`))
        return
      }
      status.className = 'me-status ok'
      status.textContent = editingId ? t('meSaved') : t('meCreated')
      // ②TC-ME — zero-friction payoff: right after CREATING an assistant, open
      // its quick-chat box so the member can immediately confirm it responds.
      const createdId = editingId ? '' : (j?.agent?.id || '')
      resetOwnForm()
      await loadMyOwnAgents()
      if (createdId) openChatForAgent(createdId)
    } catch (err) {
      status.className = 'me-status error'
      status.textContent = t('meFailedColon', escape(err?.message || String(err)))
    }
  }

  async function onOwnAgentsClick(e) {
    const editId = e.target?.getAttribute?.('data-own-edit')
    if (editId) {
      const agent = myOwnAgents.find((a) => a.id === editId)
      if (agent) enterEditMode(agent)
      return
    }
    const delId = e.target?.getAttribute?.('data-own-delete')
    if (delId) {
      if (!confirm(t('meConfirmDeleteAgent'))) return
      try {
        const r = await fetch(`/api/me/agents/${encodeURIComponent(delId)}`, { method: 'DELETE' })
        if (!r.ok) {
          const j = await r.json().catch(() => ({}))
          alert(t('meDeleteFailedErr', j?.error || `HTTP ${r.status}`))
          return
        }
        await loadMyOwnAgents()
      } catch (err) {
        alert(t('meDeleteFailedErr', err?.message || String(err)))
      }
      return
    }
    // ②TC-ME — try-chat: toggle the inline quick-chat box on this card. The box
    // is rendered once on first open; the actual send is data-chat-send below.
    const chatId = e.target?.getAttribute?.('data-own-chat')
    if (chatId) {
      const card = e.target.closest('.me-agent-card')
      const wrap = card?.querySelector('[data-chat-wrap]')
      if (!wrap) return
      if (wrap.hidden) {
        if (!wrap.dataset.rendered) { wrap.innerHTML = chatBoxHtml(chatId); wrap.dataset.rendered = '1' }
        wrap.hidden = false
        e.target.textContent = t('meChatClose')
        wrap.querySelector('[data-chat-input]')?.focus?.()
      } else {
        wrap.hidden = true
        e.target.textContent = t('meTryChat')
      }
      return
    }
    const sendChatId = e.target?.getAttribute?.('data-chat-send')
    if (sendChatId) {
      await sendOwnAgentChat(sendChatId, e.target.closest('.me-agent-card'), e.target)
      return
    }
    // v5 A-M4 — share this agent: toggle the inline access panel, add a grant,
    // or revoke one. The panel is lazy-loaded into the card on first open.
    const grantsId = e.target?.getAttribute?.('data-own-grants')
    if (grantsId) {
      const card = e.target.closest('.me-agent-card')
      const wrap = card?.querySelector('[data-grants-wrap]')
      if (!wrap) return
      if (wrap.hidden) {
        wrap.hidden = false
        e.target.textContent = t('meCollapseAccess')
        await loadAgentGrants(grantsId, wrap)
      } else {
        wrap.hidden = true
        e.target.textContent = t('meManageAccess')
      }
      return
    }
    const addFor = e.target?.getAttribute?.('data-grant-add')
    if (addFor) {
      await submitAgentGrant(addFor, e.target.closest('[data-grants-wrap]'))
      return
    }
    const revokeKey = e.target?.getAttribute?.('data-grant-remove')
    if (revokeKey) {
      const agentId = e.target.getAttribute('data-grant-agent')
      if (!confirm(t('meConfirmRevokeGrant'))) return
      await removeAgentGrant(agentId, revokeKey, e.target.closest('[data-grants-wrap]'))
      return
    }
  }

  // ---- v5 A-M4 — agent access grants (sharing) --------------------------
  // An agent's owner shares it with other principals. Co-ownership (grant a
  // user 'owner') is the functional level today: the grantee then sees + manages
  // the agent from their own workbench. viewer / editor are recorded for when
  // finer agent-level enforcement lands. The host owns the owner gate + the
  // orphan guard (you can't leave an agent with no owner), so the UI just
  // surfaces its errors.
  const GRANT_KIND_KEYS = { user: 'meGrantKindUser', agent: 'meGrantKindAgent', peer: 'meGrantKindPeer', hub: 'meGrantKindHub' }
  const GRANT_PERM_KEYS = { viewer: 'meGrantPermViewer', editor: 'meGrantPermEditor', owner: 'meGrantPermOwner' }
  const grantKindLabel = (k) => (GRANT_KIND_KEYS[k] ? t(GRANT_KIND_KEYS[k]) : k)
  const grantPermLabel = (p) => (GRANT_PERM_KEYS[p] ? t(GRANT_PERM_KEYS[p]) : p)

  async function loadAgentGrants(agentId, wrap) {
    if (!wrap) return
    wrap.innerHTML = `<p class="me-meta">${t('meLoading')}</p>`
    try {
      const r = await fetch(`/api/me/agents/${encodeURIComponent(agentId)}/grants`)
      if (!r.ok) {
        wrap.innerHTML = `<p class="me-meta">${t('meLoadFailedHttp', r.status)}</p>`
        return
      }
      const j = await r.json()
      const grants = Array.isArray(j?.grants) ? j.grants : []
      wrap.innerHTML = renderGrantsPanel(agentId, grants)
    } catch (err) {
      wrap.innerHTML = `<p class="me-meta">${escape(t('meLoadFailedErr', err?.message || String(err)))}</p>`
    }
  }

  function renderGrantsPanel(agentId, grants) {
    const rows = grants.length
      ? grants.map((g) => renderGrantRow(agentId, g)).join('')
      : `<p class="me-meta">${t('meNoGrants')}</p>`
    const kindOpts = Object.keys(GRANT_KIND_KEYS)
      .filter((k) => k !== 'hub') // member sharing targets a user / agent / peer
      .map((k) => `<option value="${k}">${escape(grantKindLabel(k))}</option>`)
      .join('')
    const permOpts = Object.keys(GRANT_PERM_KEYS)
      .map((p) => `<option value="${p}">${escape(grantPermLabel(p))}</option>`)
      .join('')
    return `
      <div class="me-grants-list">${rows}</div>
      <div class="me-grant-add">
        <select data-grant-kind aria-label="${escape(t('meGrantKindAria'))}">${kindOpts}</select>
        <input type="text" data-grant-pid placeholder="${escape(t('meGrantPidPlaceholder'))}" autocomplete="off" />
        <select data-grant-perm aria-label="${escape(t('meGrantPermAria'))}">${permOpts}</select>
        <button type="button" class="me-secondary-btn" data-grant-add="${escape(agentId)}">${t('meGrantAdd')}</button>
      </div>
      <div class="me-status" data-grant-status></div>`
  }

  function renderGrantRow(agentId, g) {
    const kindLabel = grantKindLabel(g.principalKind)
    const permLabel = grantPermLabel(g.perm)
    const selfTag = g.isSelf ? ` <span class="me-meta">${t('meGrantSelf')}</span>` : ''
    return `
      <div class="me-grant-row">
        <span class="me-cap-chip">${escape(permLabel)}</span>
        <span class="me-grant-who">${escape(kindLabel)} · <code>${escape(g.principalId)}</code>${selfTag}</span>
        <button type="button" class="me-secondary-btn me-danger-btn"
          data-grant-remove="${escape(g.principalKey)}" data-grant-agent="${escape(agentId)}">${t('meRevoke')}</button>
      </div>`
  }

  async function submitAgentGrant(agentId, wrap) {
    if (!wrap) return
    const kind = wrap.querySelector('[data-grant-kind]')?.value
    const pid = wrap.querySelector('[data-grant-pid]')?.value?.trim()
    const perm = wrap.querySelector('[data-grant-perm]')?.value
    const status = wrap.querySelector('[data-grant-status]')
    if (!pid) {
      if (status) { status.textContent = t('meGrantNeedPid'); status.className = 'me-status error' }
      return
    }
    if (status) { status.textContent = t('meGranting'); status.className = 'me-status' }
    try {
      const r = await fetch(`/api/me/agents/${encodeURIComponent(agentId)}/grants`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ principalKind: kind, principalId: pid, perm }),
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) {
        if (status) { status.textContent = t('meFailedColon', escape(j?.error || `HTTP ${r.status}`)); status.className = 'me-status error' }
        return
      }
      await loadAgentGrants(agentId, wrap) // re-render the panel (stays open)
    } catch (err) {
      if (status) { status.textContent = t('meFailedColon', escape(err?.message || String(err))); status.className = 'me-status error' }
    }
  }

  async function removeAgentGrant(agentId, principalKey, wrap) {
    try {
      const r = await fetch(
        `/api/me/agents/${encodeURIComponent(agentId)}/grants/${encodeURIComponent(principalKey)}`,
        { method: 'DELETE' },
      )
      if (!r.ok) {
        const j = await r.json().catch(() => ({}))
        alert(t('meRevokeFailedErr', j?.error || `HTTP ${r.status}`))
        return
      }
      await loadAgentGrants(agentId, wrap)
    } catch (err) {
      alert(t('meRevokeFailedErr', err?.message || String(err)))
    }
  }

  // v5 A-M3 — my own API keys ("bring your own key"). The member supplies a
  // raw key; the server stores it encrypted under their account and never
  // returns it. List shows metadata + delete only (rotate = delete + re-add).
  // The helpers above use these as a fallback when the org has no key.
  let myCredentials = []

  async function loadMyCredentials() {
    const list = document.getElementById('me-cred-list')
    if (!list) return
    list.innerHTML = `<p class="me-meta">${t('meLoading')}</p>`
    try {
      const r = await fetch('/api/me/credentials')
      if (!r.ok) {
        list.innerHTML = `<p class="me-meta">${t('meLoadFailedHttp', r.status)}</p>`
        return
      }
      const j = await r.json()
      myCredentials = Array.isArray(j?.credentials) ? j.credentials : []
      populateCredProviderSelect(Array.isArray(j?.providers) ? j.providers : [])
      if (myCredentials.length === 0) {
        list.innerHTML = `<p class="me-meta">${t('meNoCreds')}</p>`
        return
      }
      list.innerHTML = myCredentials.map(renderCredCard).join('')
    } catch (err) {
      list.innerHTML = `<p class="me-meta">${escape(t('meLoadFailedErr', err?.message || String(err)))}</p>`
    }
  }

  function populateCredProviderSelect(providers) {
    const sel = document.getElementById('me-cred-provider')
    if (!sel || sel.dataset.loaded === '1') return
    if (providers.length === 0) {
      sel.innerHTML = `<option value="">${escape(t('meNoProviders'))}</option>`
      return
    }
    sel.innerHTML = providers.map((p) => `<option value="${escape(p)}">${escape(p)}</option>`).join('')
    sel.dataset.loaded = '1'
    // ⑨-M2 — once real provider options exist, wire the "how to get a key"
    // guide (change → re-render + initial render for the first option).
    wireKeyGuide('me-cred-provider', 'me-cred-guide-body')
  }

  function renderCredCard(c) {
    const label = c.label ? ` · ${escape(c.label)}` : ''
    const created = c.createdAt ? new Date(c.createdAt).toLocaleDateString() : ''
    return `
      <div class="me-agent-card" data-cred-id="${escape(c.id)}">
        <div class="me-agent-head">
          <span class="me-agent-dot me-agent-online" title="${escape(t('meCredSavedTitle'))}"></span>
          <strong>${escape(c.provider || '')}</strong>
          <span class="me-meta">${label}${created ? ' · ' + escape(created) : ''}</span>
        </div>
        <div class="me-own-agent-row-actions">
          <button type="button" class="me-secondary-btn me-danger-btn" data-cred-delete="${escape(c.id)}">${t('meDelete')}</button>
        </div>
      </div>`
  }

  async function submitCredential(e) {
    e.preventDefault()
    const status = document.getElementById('me-cred-status')
    status.className = 'me-status'
    status.textContent = t('meSavingDots')
    const body = {
      provider: document.getElementById('me-cred-provider').value,
      apiKey: document.getElementById('me-cred-key').value,
      label: document.getElementById('me-cred-label').value.trim(),
    }
    try {
      const r = await fetch('/api/me/credentials', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) {
        status.className = 'me-status error'
        status.textContent = t('meFailedColon', escape(j?.error || `HTTP ${r.status}`))
        return
      }
      status.className = 'me-status ok'
      status.textContent = t('meSaved')
      document.getElementById('me-cred-form').reset()
      await loadMyCredentials()
      // The just-added key may unlock a real provider for the agent picker above.
      await refreshProviderSelect()
    } catch (err) {
      status.className = 'me-status error'
      status.textContent = t('meFailedColon', escape(err?.message || String(err)))
    }
  }

  // ease-of-use ①TC-ME — member "test connection": probe the typed BYO key
  // WITHOUT saving it, so a wrong key / wrong provider / empty balance is
  // caught before the member commits it. POSTs the member probe
  // (/api/me/test-llm-key — provider-restricted to anthropic/openai, no
  // baseURL → zero arbitrary-endpoint surface) and renders the verdict via the
  // SAME describeKeyTest() words map the setup wizard + admin form use.
  async function submitTestCredential() {
    const status = document.getElementById('me-cred-status')
    const provider = document.getElementById('me-cred-provider').value
    const apiKey = document.getElementById('me-cred-key').value.trim()
    const btn = document.getElementById('me-cred-test')
    if (!apiKey) {
      status.className = 'me-status error'
      status.textContent = t('testConnNeedKey')
      return
    }
    status.className = 'me-status'
    status.textContent = t('testConnTesting')
    if (btn) btn.disabled = true
    try {
      const r = await fetch('/api/me/test-llm-key', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, apiKey }),
      })
      if (!r.ok) {
        const j = await r.json().catch(() => ({}))
        status.className = 'me-status error'
        status.textContent = j?.error || `HTTP ${r.status}`
        return
      }
      const d = window.Gotong.describeKeyTest(await r.json())
      status.className = 'me-status ' + (d.level === 'ok' ? 'ok' : 'error')
      status.textContent = d.text
    } catch (err) {
      status.className = 'me-status error'
      status.textContent = err?.message || String(err)
    } finally {
      if (btn) btn.disabled = false
    }
  }

  async function onCredListClick(e) {
    const delId = e.target?.getAttribute?.('data-cred-delete')
    if (!delId) return
    if (!confirm(t('meConfirmDeleteCred'))) return
    try {
      const r = await fetch(`/api/me/credentials/${encodeURIComponent(delId)}`, { method: 'DELETE' })
      if (!r.ok) {
        const j = await r.json().catch(() => ({}))
        alert(t('meDeleteFailedErr', j?.error || `HTTP ${r.status}`))
        return
      }
      await loadMyCredentials()
      // A removed key may drop its provider from the agent picker above.
      await refreshProviderSelect()
    } catch (err) {
      alert(t('meDeleteFailedErr', err?.message || String(err)))
    }
  }

  // ---- Personal Butler M6c — "what it remembers about you" (被遗忘权) ------
  // The butler keeps long-term memory; this view lets the member SEE it, FORGET
  // one entry or everything, and EXPORT the lot. All four routes force the
  // session userId server-side, so this only ever touches the member's OWN
  // per-user memory namespace. Both lists delegate their forget clicks through
  // the same handler (the rendered card carries data-mem-forget=<id>).
  function memKindLabel(kind) {
    if (kind === 'semantic') return t('meButlerMemKindSemantic')
    if (kind === 'episodic') return t('meButlerMemKindEpisodic')
    return escape(kind || '')
  }

  // Decision ③ — show which CLUSTER a fact lives in. A clustered semantic entry
  // leads with its topic; an untagged / episodic one falls back to the kind.
  function memTierLabel(tier) {
    switch (tier) {
      case 'persona': return t('meButlerMemTierPersona')
      case 'projects': return t('meButlerMemTierProjects')
      case 'people': return t('meButlerMemTierPeople')
      case 'commitments': return t('meButlerMemTierCommitments')
      case 'misc': return t('meButlerMemTierMisc')
      default: return escape(tier || '')
    }
  }
  function memLevelLabel(level) {
    if (level === 'digest') return t('meButlerMemLevelDigest')
    if (level === 'profile') return t('meButlerMemLevelProfile')
    return ''
  }

  function renderMemCard(e) {
    const when = e.ts ? new Date(e.ts).toLocaleString() : ''
    const chips = []
    // primary tag: cluster for a clustered fact, else the kind
    chips.push(`<span class="me-tag">${e.tier ? memTierLabel(e.tier) : memKindLabel(e.kind)}</span>`)
    const lvl = memLevelLabel(e.level)
    if (lvl) chips.push(`<span class="me-tag">${lvl}</span>`)
    if (typeof e.importance === 'number') {
      chips.push(`<span class="me-tag">${escape(t('meButlerMemImportance', e.importance))}</span>`)
    }
    // Long-term tags (E/F/G/D) — only present when the butler organized the fact
    // that way, so a plain entry shows nothing extra.
    if (typeof e.active === 'boolean') {
      chips.push(`<span class="me-tag">${e.active ? t('meButlerMemActive') : t('meButlerMemClosed')}</span>`)
    }
    if (typeof e.recallCount === 'number' && e.recallCount > 0) {
      chips.push(`<span class="me-tag">${escape(t('meButlerMemRecalls', e.recallCount))}</span>`)
    }
    if (Array.isArray(e.links) && e.links.length) {
      chips.push(`<span class="me-tag">${escape(t('meButlerMemLinks', e.links.length))}</span>`)
    }
    if (e.form === 'procedure') {
      chips.push(`<span class="me-tag">${t('meButlerMemProcedure')}</span>`)
    }
    const steps = (e.form === 'procedure' && Array.isArray(e.steps) && e.steps.length)
      ? `<ol class="me-mem-steps">${e.steps.map((s) => `<li>${escape(String(s))}</li>`).join('')}</ol>`
      : ''
    return `
      <div class="me-agent-card" data-mem-id="${escape(e.id)}">
        <div class="me-agent-head">
          ${chips.join('')}
          <span class="me-meta">${when ? escape(when) : ''}</span>
        </div>
        <div class="me-agent-body">${escape(e.text || '')}</div>
        ${steps}
        <div class="me-own-agent-row-actions">
          <button type="button" class="me-secondary-btn me-danger-btn" data-mem-forget="${escape(e.id)}">${t('meButlerMemForget')}</button>
        </div>
      </div>`
  }

  async function loadButlerMemory() {
    const profileEl = document.getElementById('me-butler-mem-profile')
    const recentEl = document.getElementById('me-butler-mem-recent')
    if (!profileEl || !recentEl) return
    profileEl.innerHTML = `<p class="me-meta">${t('meButlerMemLoading')}</p>`
    recentEl.innerHTML = ''
    try {
      const r = await fetch('/api/me/butler/memory')
      if (!r.ok) {
        profileEl.innerHTML = `<p class="me-meta">${t('meLoadFailedHttp', r.status)}</p>`
        return
      }
      const j = await r.json()
      const profile = Array.isArray(j?.profile) ? j.profile : []
      const recent = Array.isArray(j?.recent) ? j.recent : []
      // MR2: read-only "上次复盘" line from the last dreaming sweep (counts only).
      const dreamEl = document.getElementById('me-butler-mem-dream')
      if (dreamEl) {
        const d = j?.lastDream
        if (d && typeof d.promoted === 'number' && typeof d.pruned === 'number') {
          dreamEl.textContent = t('meButlerMemLastDream', d.promoted, d.pruned)
          dreamEl.hidden = false
        } else {
          dreamEl.textContent = ''
          dreamEl.hidden = true
        }
      }
      // MR4: read-only "上次维护" line from the last 6h maintenance pass (liveness).
      const maintEl = document.getElementById('me-butler-mem-maint')
      if (maintEl) {
        const s = j?.lastStatus
        if (s && typeof s.writtenAt === 'number') {
          maintEl.textContent = t('meButlerMemLastMaint', escape(String(s.summary || '')))
          maintEl.hidden = false
        } else {
          maintEl.textContent = ''
          maintEl.hidden = true
        }
      }
      profileEl.innerHTML = profile.length
        ? profile.map(renderMemCard).join('')
        : `<p class="me-meta">${t('meButlerMemEmpty')}</p>`
      recentEl.innerHTML = recent.length
        ? recent.map(renderMemCard).join('')
        : `<p class="me-meta">${t('meButlerMemEmpty')}</p>`
    } catch (err) {
      profileEl.innerHTML = `<p class="me-meta">${escape(t('meLoadFailedErr', err?.message || String(err)))}</p>`
    }
  }

  async function onButlerMemListClick(e) {
    const id = e.target?.getAttribute?.('data-mem-forget')
    if (!id) return
    if (!confirm(t('meButlerMemForgetConfirm'))) return
    const status = document.getElementById('me-butler-mem-status')
    try {
      const r = await fetch(`/api/me/butler/memory/${encodeURIComponent(id)}`, { method: 'DELETE' })
      if (!r.ok) {
        const j = await r.json().catch(() => ({}))
        if (status) { status.className = 'me-status error'; status.textContent = t('meFailedColon', escape(j?.error || `HTTP ${r.status}`)) }
        return
      }
      if (status) { status.className = 'me-status ok'; status.textContent = t('meButlerMemForgotten') }
      await loadButlerMemory()
    } catch (err) {
      if (status) { status.className = 'me-status error'; status.textContent = t('meFailedColon', escape(err?.message || String(err))) }
    }
  }

  async function forgetAllButlerMemory() {
    if (!confirm(t('meButlerMemForgetAllConfirm'))) return
    const status = document.getElementById('me-butler-mem-status')
    try {
      const r = await fetch('/api/me/butler/memory', { method: 'DELETE' })
      if (!r.ok) {
        const j = await r.json().catch(() => ({}))
        if (status) { status.className = 'me-status error'; status.textContent = t('meFailedColon', escape(j?.error || `HTTP ${r.status}`)) }
        return
      }
      if (status) { status.className = 'me-status ok'; status.textContent = t('meButlerMemForgotten') }
      await loadButlerMemory()
    } catch (err) {
      if (status) { status.className = 'me-status error'; status.textContent = t('meFailedColon', escape(err?.message || String(err))) }
    }
  }

  async function exportButlerMemory() {
    const status = document.getElementById('me-butler-mem-status')
    try {
      const r = await fetch('/api/me/butler/memory/export')
      if (!r.ok) {
        if (status) { status.className = 'me-status error'; status.textContent = t('meLoadFailedHttp', r.status) }
        return
      }
      const j = await r.json()
      const entries = Array.isArray(j?.entries) ? j.entries : []
      // Trigger a client-side download of the full export as JSON — no server
      // round-trip, the bytes the member already holds.
      const blob = new Blob([JSON.stringify(entries, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = 'butler-memory.json'
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
      if (status) { status.className = 'me-status ok'; status.textContent = t('meButlerMemExported', entries.length) }
    } catch (err) {
      if (status) { status.className = 'me-status error'; status.textContent = t('meFailedColon', escape(err?.message || String(err))) }
    }
  }

  // ---- Settings tab -----------------------------------------------------
  async function renderSettings() {
    if (!SIGNED_IN) return
    const acct = document.getElementById('settings-account')
    if (acct) {
      try {
        const r = await fetch('/api/admin/identity/me')
        if (r.ok) {
          const j = await r.json()
          const u = j?.user || j
          acct.innerHTML = `
            ${escape(u.displayName || '')} · ${escape(u.email || '')} · ${t('meRoleWord')} <code>${escape(u.role || role)}</code>
          `
        }
      } catch { /* meh */ }
    }
    bindOnce(document.getElementById('settings-password-form'), 'submit', submitPasswordChange)
    // Route B P1-M3f — two-factor (TOTP) self-service panel.
    renderMfa().catch((err) => console.error('[app] renderMfa failed', err))
  }

  // ---- Two-factor (TOTP) self-service (Route B P1-M3f) -----------------
  // Renders the current MFA state into #settings-mfa and wires the
  // enroll → confirm → disable controls. The plaintext secret is shown
  // exactly once (on enroll) for manual key entry; otpauth:// is offered
  // as a link. QR image rendering is a later nicety — manual key entry
  // works in every authenticator app.
  async function renderMfa() {
    const host = document.getElementById('settings-mfa')
    if (!host || !SIGNED_IN) return
    let state = 'none'
    try {
      const r = await fetch('/api/me/totp')
      if (r.status === 503) {
        host.innerHTML = `<p class="hint">${escape(t('meMfaNoCrypto'))}</p>`
        return
      }
      if (r.ok) state = (await r.json())?.state || 'none'
    } catch {
      host.innerHTML = `<p class="hint">${escape(t('meMfaLoadFailed'))}</p>`
      return
    }

    if (state === 'active') {
      host.innerHTML =
        `<p>${escape(t('meMfaStatusWord'))}<strong>${escape(t('meMfaStatusEnabled'))}</strong></p>` +
        `<label>${escape(t('meMfaDisableLabel'))}` +
        `<input id="mfa-disable-code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="8" placeholder="${escape(t('meMfaCodePlaceholder'))}" /></label>` +
        `<button id="mfa-disable-btn" type="button" class="me-secondary-btn">${escape(t('meMfaDisableBtn'))}</button>` +
        '<div id="mfa-status" class="me-status"></div>'
      document.getElementById('mfa-disable-btn')?.addEventListener('click', () => {
        const code = String(document.getElementById('mfa-disable-code')?.value || '').trim()
        mfaPost('/api/me/totp/disable', { code }, t('meMfaDisabled'))
      })
      return
    }

    if (state === 'pending') {
      host.innerHTML =
        `<p>${escape(t('meMfaStatusWord'))}<strong>${escape(t('meMfaStatusPending'))}</strong>${escape(t('meMfaStatusPendingNote'))}</p>` +
        `<label>${escape(t('meMfaConfirmLabel'))}` +
        `<input id="mfa-confirm-code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="8" placeholder="${escape(t('meMfaCodePlaceholder'))}" /></label>` +
        '<div class="settings-actions">' +
        `<button id="mfa-confirm-btn" type="button" class="me-primary-btn">${escape(t('meMfaConfirmBtn'))}</button>` +
        `<button id="mfa-restart-btn" type="button" class="me-secondary-btn">${escape(t('meMfaRegenBtn'))}</button>` +
        `<button id="mfa-cancel-btn" type="button" class="me-secondary-btn">${escape(t('meCancel'))}</button>` +
        '</div><div id="mfa-status" class="me-status"></div>'
      document.getElementById('mfa-confirm-btn')?.addEventListener('click', () => {
        const code = String(document.getElementById('mfa-confirm-code')?.value || '').trim()
        mfaPost('/api/me/totp/confirm', { code }, t('meMfaEnabled'))
      })
      document.getElementById('mfa-restart-btn')?.addEventListener('click', () => startMfaEnroll())
      // A pending (never-confirmed) enrollment can be cancelled with no code.
      document.getElementById('mfa-cancel-btn')?.addEventListener('click', () => {
        mfaPost('/api/me/totp/disable', {}, t('meMfaSetupCancelled'))
      })
      return
    }

    // state === 'none'
    host.innerHTML =
      `<p class="hint">${escape(t('meMfaIntro'))}</p>` +
      `<button id="mfa-enroll-btn" type="button" class="me-primary-btn">${escape(t('meMfaEnrollBtn'))}</button>` +
      '<div id="mfa-status" class="me-status"></div>'
    document.getElementById('mfa-enroll-btn')?.addEventListener('click', () => startMfaEnroll())
  }

  async function startMfaEnroll() {
    const host = document.getElementById('settings-mfa')
    if (!host) return
    host.innerHTML = `<div id="mfa-status" class="me-status">${escape(t('meMfaGenerating'))}</div>`
    try {
      const r = await fetch('/api/me/totp/enroll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) {
        host.innerHTML =
          '<div id="mfa-status" class="me-status error">' +
          escape(j?.error || t('meMfaEnrollFailedHttp', r.status)) +
          '</div>'
        return
      }
      host.innerHTML =
        `<p>${escape(t('meMfaAddKey'))}</p>` +
        `<p><code class="mfa-secret">${escape(j.secretBase32 || '')}</code></p>` +
        `<p class="hint"><a href="${escape(j.otpauthUri || '')}">${escape(t('meMfaOtpauthLink'))}</a>${escape(t('meMfaQrTodo'))}</p>` +
        `<label>${escape(t('meMfaEnterCode'))}` +
        `<input id="mfa-confirm-code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="8" placeholder="${escape(t('meMfaCodePlaceholder'))}" /></label>` +
        `<button id="mfa-confirm-btn" type="button" class="me-primary-btn">${escape(t('meMfaConfirmBtn'))}</button>` +
        '<div id="mfa-status" class="me-status"></div>'
      document.getElementById('mfa-confirm-btn')?.addEventListener('click', () => {
        const code = String(document.getElementById('mfa-confirm-code')?.value || '').trim()
        mfaPost('/api/me/totp/confirm', { code }, t('meMfaEnabled'))
      })
    } catch (err) {
      host.innerHTML =
        '<div id="mfa-status" class="me-status error">' + escape(t('meMfaEnrollFailedErr', String(err?.message || err))) + '</div>'
    }
  }

  // POST a TOTP action; on success re-render to reflect the new state, on
  // failure keep the current panel and show the error inline.
  async function mfaPost(url, body, okMsg) {
    const status = document.getElementById('mfa-status')
    if (status) {
      status.className = 'me-status'
      status.textContent = t('meSubmitting')
    }
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) {
        const s = document.getElementById('mfa-status')
        if (s) {
          s.className = 'me-status error'
          s.textContent = j?.error || t('meOpFailedHttp', r.status)
        }
        return
      }
      await renderMfa()
    } catch (err) {
      const s = document.getElementById('mfa-status')
      if (s) {
        s.className = 'me-status error'
        s.textContent = t('meOpFailedErr', err?.message || err)
      }
    }
    void okMsg // state change is self-evident after re-render; keep arg for clarity
  }

  async function submitPasswordChange(e) {
    e.preventDefault()
    const form = e.currentTarget
    const status = document.getElementById('settings-password-status')
    status.className = 'me-status'
    status.textContent = t('meSubmitting')
    const fd = new FormData(form)
    try {
      const r = await fetch('/api/admin/identity/me/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          currentPassword: String(fd.get('current') || ''),
          newPassword: String(fd.get('next') || ''),
        }),
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) {
        status.className = 'me-status error'
        status.textContent = j?.error || t('mePwChangeFailedHttp', r.status)
        return
      }
      status.className = 'me-status ok'
      status.textContent = t('mePwUpdated')
      form.reset()
    } catch (err) {
      status.className = 'me-status error'
      status.textContent = t('mePwChangeFailedErr', err?.message || err)
    }
  }

  // ---- Dynamic load of admin.js + satellite bundles --------------------
  //
  // Loaded only when role permits — these bundles target #managed-agents
  // / #users-panel DOM verbatim and their init paths assume the admin
  // shell is real. Loading them for member/viewer would either no-op
  // silently (best case) or throw on missing DOM (worst case).
  //
  // SHELL-M4.5 (fork B2's main increment) — the serial everything-chain is now
  // BY-CONFIG: a satellite loads only when its owning tab survived
  // effectiveTabs(). This is the second layer of the no-privilege-escalation
  // gate: a member config listing 'users' renders no button (effectiveTabs ∩
  // role) AND — for an admin whose config drops 'users' — identity-ui.js is
  // never even fetched. The server 403s regardless (layer three).
  //
  // Chosen by CONFIG, not by simple mode: simple mode is a live localStorage
  // toggle (no reload), so the bundles behind its hidden tabs must already be
  // there when it flips off — same semantics as before.
  //
  // The core pair is shared by the whole admin family: admin.js owns the
  // overview/agents/workflows/tasks/activity/services/mcp/reallife tabs plus
  // the `gotong:tabchange` side-effect listener, and admin-wf-assist.js MUST
  // precede it (it registers window.Gotong.installWorkflowAssist, which
  // admin.js calls at IIFE init). Satellites stay in the historical order.
  const CORE_ADMIN_BUNDLES = ['/admin-wf-assist.js', '/admin.js']
  const TAB_BUNDLES = [
    // SW-M9 A-M8 operator-steward + setting-ops M4 console both live on the
    // overview tab; self-contained (window.Gotong + own DOM) like the rest.
    { tab: 'overview', srcs: ['/operator-steward-ui.js', '/setting-ops-ui.js'] },
    { tab: 'users', srcs: ['/identity-ui.js'] },
    { tab: 'quotas', srcs: ['/quotas-ui.js'] },
    { tab: 'reputation', srcs: ['/reputation-ui.js'] },
    { tab: 'usage', srcs: ['/usage-ui.js'] },
    {
      tab: 'federation',
      srcs: ['/peer-admin-ui.js', '/peer-manifest-ui.js', '/peer-summary-ui.js', '/a2a-ui.js'],
    },
    { tab: 'oidc', srcs: ['/oidc-ui.js'] },
    { tab: 'saml', srcs: ['/saml-ui.js'] },
  ]

  function loadAdminBundles() {
    if (!ADMIN_OR_OWNER) return
    const tabs = new Set(effectiveTabs())
    // No admin-family tab in the skeleton (config trimmed them all) → the
    // whole admin layer stays unfetched; home/panel/settings are app.js/
    // sdui-ui territory and need none of it.
    if (![...tabs].some((id) => ADMIN_TABS.has(id))) return
    const srcs = [...CORE_ADMIN_BUNDLES]
    for (const entry of TAB_BUNDLES) {
      if (tabs.has(entry.tab)) srcs.push(...entry.srcs)
    }
    const inject = (src) => new Promise((resolve, reject) => {
      const s = document.createElement('script')
      s.src = src
      s.onload = resolve
      s.onerror = reject
      document.head.appendChild(s)
    })
    srcs
      .reduce((p, src) => p.then(() => inject(src)), Promise.resolve())
      .catch((err) => {
        console.error('[app] failed to load admin bundles', err)
      })
  }

  // ---- Boot ------------------------------------------------------------
  document.addEventListener('DOMContentLoaded', async () => {
    renderRoleBadge()
    applyRoleVisibility()
    if (!SIGNED_IN) {
      // Bootstrap mode takes precedence — when the host is freshly
      // booted and the owner has no password, we skip the login form
      // (it would 401 the operator anyway) and walk them through the
      // setup wizard. If maybeStartSetupWizard returns false we're in
      // the normal anonymous case → attach the login form.
      const wizardStarted = await maybeStartSetupWizard()
      if (!wizardStarted) {
        attachLoginForm()
        // SSO buttons sit alongside the password form; only the wizard
        // (fresh host, no owner yet) suppresses them.
        renderSsoButtons()
      }
      return
    }
    // DEPLOY-C followup — an authenticated operator (admin-link.txt /
    // mint-admin-token session) can land here while first-run bootstrap is
    // still pending. That's the Docker compose path: requests arrive from
    // the bridge gateway, never loopback, so the anonymous wizard flow
    // above is unreachable — the operator signs in with the one-shot admin
    // URL instead. Surface the SAME wizard; its /api/setup/* writes accept
    // the operator session as a second trust anchor server-side. Gated on
    // the server-injected BOOTSTRAP_PENDING meta so the steady-state boot
    // stays synchronous to first paint (maybeStartSetupWizard re-confirms
    // against the authoritative flag route — the meta is a hint). Every
    // wizard exit reloads, by which time bootstrap is done and boot falls
    // through to the normal shell below.
    if (ADMIN_OR_OWNER && BOOTSTRAP_PENDING) {
      const wizardStarted = await maybeStartSetupWizard()
      if (wizardStarted) return
    }
    // Signed in — resolve the skeleton config, then reveal tabbar and wire
    // everything. SHELL-M4.5: the await is deliberate (bounded at 4s,
    // fail-soft to the role default) — the tabbar is GENERATED from the
    // answer and loadAdminBundles picks its set from it, so resolving first
    // means no wrong-skeleton flash and no bundle fetched for a tab the
    // config removed.
    await resolveTabConfig()
    show($('#admin-tabbar'))
    wireTabs()
    attachLogout()
    // Phase 7 M5 — fetch org mode and apply body class. Drives CSS
    // overrides (personal mode hides role badge + tweaks subtitle copy)
    // and decides whether to render the "升级到团队" button.
    applyOrgMode().catch((err) => console.warn('[app] applyOrgMode failed', err))
    renderHome().catch((err) => console.error('[app] renderHome failed', err))
    renderSettings().catch((err) => console.error('[app] renderSettings failed', err))
    loadAdminBundles()

    // REL-7 — re-render the JS-rendered /me panels when the language toggle
    // fires. applyStaticI18n (in app-core) already handles markup with
    // [data-i18n]; this covers the dynamic lists/cards. The bindOnce guards
    // above keep re-running renderHome/renderSettings idempotent (no stacked
    // listeners on the static buttons/forms). applyOrgMode re-asserts the
    // personal-mode subtitle, which applyStaticI18n would otherwise reset to
    // the generic team subtitle.
    window.Gotong.onLangChange(() => {
      if (!SIGNED_IN) return
      applyOrgMode().catch((err) => console.warn('[app] applyOrgMode (lang) failed', err))
      renderHome().catch((err) => console.error('[app] renderHome (lang) failed', err))
      renderSettings().catch((err) => console.error('[app] renderSettings (lang) failed', err))
    })
    // ease-of-use RT-M2 — when the member navigates back to the home tab, re-arm
    // the recent-runs poll (the panel isn't re-rendered on a tab switch). Wired
    // AFTER wireTabs above, so the boot-time tabchange has already fired and
    // this listener doesn't trigger a redundant startup fetch.
    window.addEventListener('gotong:tabchange', (ev) => {
      if (ev?.detail?.name === 'home') armMyRunsPollOnReturn()
    })
  })

  // Phase 7 M5 — org mode body-class + upgrade-button wiring.
  // Calls GET /api/me/mode (signed-in only), sets body.mode-personal or
  // body.mode-team, and injects an "升级到团队" button when the caller
  // is owner AND mode is personal.
  async function applyOrgMode() {
    let info = { mode: 'team', canUpgrade: false }
    try {
      const r = await fetch('/api/me/mode')
      if (r.ok) info = await r.json()
    } catch (err) {
      console.warn('[app] /api/me/mode failed', err)
    }
    const body = document.body
    body.classList.remove('mode-personal', 'mode-team')
    body.classList.add(`mode-${info.mode}`)
    // Subtitle copy: personal mode users shouldn't see "管理员控制台"
    // even when they're owner — that's a team concept.
    const subtitle = $('#role-subtitle')
    if (subtitle && info.mode === 'personal') {
      subtitle.textContent = t('meSubtitlePersonal')
    }
    // Upgrade button — injected into settings tab when applicable.
    if (info.canUpgrade) {
      wireUpgradeButton()
    }
  }

  function wireUpgradeButton() {
    // Find a stable injection point in settings; if the settings tab
    // hasn't rendered yet, retry on next tick.
    const slot = $('#settings-upgrade-slot')
    if (!slot) {
      setTimeout(wireUpgradeButton, 100)
      return
    }
    if (slot.dataset.wired === '1') return
    slot.dataset.wired = '1'
    slot.innerHTML =
      `<button id="upgrade-team-btn" type="button" class="btn-primary">${escape(t('meUpgradeBtn'))}</button>` +
      `<p class="hint">${escape(t('meUpgradeHint'))}</p>` +
      '<span id="upgrade-status" class="login-status"></span>'
    const btn = $('#upgrade-team-btn')
    const status = $('#upgrade-status')
    btn?.addEventListener('click', async () => {
      if (!window.confirm(t('meConfirmUpgrade'))) return
      btn.disabled = true
      status.textContent = t('meUpgrading')
      try {
        const r = await fetch('/api/admin/identity/org-mode', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'team' }),
        })
        if (!r.ok) {
          const j = await r.json().catch(() => ({}))
          status.textContent = t('meUpgradeFailed', j?.error || r.status)
          status.className = 'login-status error'
          btn.disabled = false
          return
        }
        status.textContent = t('meUpgradeOk')
        status.className = 'login-status ok'
        setTimeout(() => window.location.reload(), 600)
      } catch (err) {
        status.textContent = t('meUpgradeFailed', err?.message || err)
        status.className = 'login-status error'
        btn.disabled = false
      }
    })
  }
})()

// PWA (Phase 12 M9) — register the app-shell service worker. Registration
// only works in a secure context (https, or http on localhost / 127.0.0.1),
// so a plain-http LAN host simply skips it. Failures are non-fatal: the app
// is fully functional without offline support, so we swallow the error.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((err) => {
      console.debug('SW registration skipped/failed (non-fatal):', err)
    })
  })
}
