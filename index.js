/**
 * Model dispatcher — a DSH host plugin with three cooperating behaviors:
 *
 * 1. TASK ROUTING. Every delegated subagent child (a session with a parent)
 *    gets its model chosen by task type: the child's creation label (the
 *    delegation `description`) and, when the label matches no rule, its
 *    first task prompt are matched against the ordered `routing.routes`
 *    rules. Each rule carries an ordered candidate list (`targets`); the
 *    FIRST candidate that exists on THIS MACHINE decides the child's first
 *    model step (recorded through the official `agent.model.select()`).
 *
 *    The machine's model inventory is scanned automatically across every
 *    registered provider (remote gateways and local models alike), at
 *    startup and whenever providers or models change
 *    (`llm/adapters-updated`, `llm/models-updated`), so newly configured
 *    models apply after a restart — or live, without one. Candidate
 *    resolution: a target that NAMES a provider resolves only on that
 *    provider (explicit means exact — a provider that merely lists a model
 *    cannot always serve it); an unnamed target searches all providers,
 *    preferring the provider named after the model (the single-model
 *    gateway convention). Default candidates name NO provider, so they
 *    match by model id regardless of how the user names the provider route;
 *    only explicitly named targets are pinned to one provider. A route that
 *    fails a request with a definitive
 *    cannot-serve code (`NO_ADAPTER` provider unregistered; `UNKNOWN_MODEL`
 *    model not served; `ACCOUNT_QUOTA` the account is not entitled to the
 *    model) is demoted from the live inventory until the next scan, so
 *    later children fall to the next candidate; transient failures (rate
 *    limits, usage quotas, 5xx) never demote. Rules whose candidates all
 *    resolve to nothing are skipped with a warning — the plugin never
 *    fails a task because of routing, and the child keeps its inherited
 *    route. The root conversation agent is never touched.
 *
 *    On top of keyword routes, two structured overrides let the delegating
 *    agent express team intent directly in the task label / prompt:
 *
 *    - ROLE ROUTING (`routing.roles`). A label or prompt carrying a
 *      `[role:name]` tag is routed by that role's candidate list, checked
 *      BEFORE the keyword routes. This mirrors "智能体团队协作" (a team
 *      member has a role) at the model-routing layer: define
 *      `planner` / `coder` / `reviewer` / `researcher` once, then tag each
 *      delegation with its role. An unknown or unavailable role falls
 *      through to keyword routing instead of failing the task.
 *
 *    Both `routes` and `roles` accept an optional `strategy`:
 *    - `round-robin` (default) rotates consecutive subagents of the same
 *      rule/role across every AVAILABLE candidate in order (1st child → 1st
 *      model, 2nd → 2nd, …, wrapping back to the 1st). Rotation counts only
 *      models currently in the live inventory, so a demoted model drops out
 *      of the rotation until the next scan restores it. The counter is
 *      per-rule, in-memory, and resets on restart.
 *    - `first` keeps the original behavior — the first candidate that exists
 *      on this machine wins, the rest are fallbacks.
 *
 *    - EXPLICIT MODEL OVERRIDE (`routing.respectExplicit`). A label or
 *      prompt carrying a `[model:provider/model]` (or `[model:model]`) tag
 *      pins that exact child to that model, resolved against the live
 *      inventory. This lets the parent hand-pick a model per subagent
 *      (coexisting with the keyword router) — the equivalent of DSH's
 *      per-subagent `model`/`provider` choice, expressed as a durable tag.
 *      An unavailable tag is demoted to the next routing tier with a
 *      warning, never a failure.
 *
 * 2. FAILOVER. When the primary provider (failover.primaryProvider) fails
 *    with a 5xx server error before emitting anything, the same call is
 *    retried on each configured fallback model (resolved against the same
 *    inventory; unavailable fallbacks are skipped) instead of failing the
 *    turn. Non-5xx / non-retryable failures and successful calls pass
 *    through unchanged.
 *
 * 3. OFFICIAL MODELS. DSH's two official provider routes — `deepseek-official`
 *    (API key) and `deepseek-account` (account login) — join the local
 *    gateway inventory as an automatic second tier (`official` branch):
 *
 *    - LOCAL FIRST, OFFICIAL AS FALLBACK. Each rule's own `targets` stay in
 *      charge while ANY local candidate is available; the official pool
 *      (`official.fallbackModels`, auto-appended so the user never writes
 *      them into targets) is consulted only once the rule's local
 *      candidates have ALL dropped out — a two-tier pick in routing, and
 *      official candidates appended AFTER the configured failover chain.
 *      The official pool resolves with NAMED providers, so a local route
 *      that shares a model id (deepseek-v4-pro is also a local gateway
 *      name) can never collide with the official one. Targets that
 *      already name an official provider/model keep working unchanged and
 *      rotate with the rest; the unmatched tier never falls back to
 *      official (no match keeps inheriting the current model).
 *
 *    - BALANCE GATING. The official ACCOUNT route is probed through the
 *      optional `deepseekAccount` service injection: signed out, session
 *      expired, a zero balance, or an ACCOUNT_QUOTA failure marks the
 *      whole route dead, and the ENTIRE official account batch is skipped
 *      in one cut — official models are never retried one by one. A
 *      failed balance probe (network / server error) stays 'unknown' and
 *      keeps the route alive: a failure never becomes a zero balance. A
 *      QUOTA failure on the key route demotes that whole key route
 *      (key-level balance).
 *
 * LIVE CONFIGURATION. `routing`, `failover`, and `official` are declared
 *    `.volatile()`: the bundle's Plugins-page form edits them in place, and
 *    every consumer re-reads the branch at decision time (rules recompile,
 *    failover and official gating are re-read per stream / per scan), so
 *    form saves apply without restarting the plugin.
 */
import z from '@deepseek-ai/schemastery'

export const name = 'model-dispatcher'
export const inject = ['llm']

/** DSH's two official provider routes: `deepseek-official` (API key) and `deepseek-account` (account login). */
const OFFICIAL_PROVIDERS = new Set(['deepseek-official', 'deepseek-account'])

/** Fixed probe order of the official routes: the key route first, the account route second. */
const OFFICIAL_PROVIDER_ORDER = ['deepseek-official', 'deepseek-account']

/** Official model ids used when the live branch omits `fallbackModels` (mirrors the schema default). */
const DEFAULT_OFFICIAL_FALLBACK_MODELS = ['deepseek-v4-pro', 'deepseek-flash']

/** One candidate model target; an empty provider searches every provider for the model id. */
const Target = z.object({
  /** Provider route id; empty matches the first registered provider offering the model. */
  provider: z.string().default(''),
  /** Model id to route to. */
  model: z.string().min(1),
})

/** One role rule: a `[role:name]` tag routed to an ordered candidate list. */
const RoleRule = z.object({
  /** Role name (matched case-insensitively against a `[role:name]` tag). */
  role: z.string().min(1),
  /** Display-only note for this role. */
  note: z.string().default(''),
  /** 'round-robin' (default) = rotate across all available candidates; 'first' = first available candidate wins. */
  strategy: z.string().default('round-robin'),
  /** Ordered candidate targets; round-robin rotates across them, first uses the first available. */
  targets: z.array(Target).default([]),
})

export const Config = z.object({
  routing: z.object({
    enabled: z.boolean().default(true),
    routes: z.array(z.object({
      /** Display-only note for this rule. */
      note: z.string().default(''),
      /** RegExp source (flags "i") matched against the task label and prompt. */
      match: z.string().min(1),
      /** 'round-robin' (default) = rotate across all available candidates; 'first' = first available candidate wins. */
      strategy: z.string().default('round-robin'),
      /** Ordered candidate targets; round-robin rotates across them, first uses the first available. */
      targets: z.array(Target).default([]),
    })).default([
      {
        note: 'code / implementation tasks',
        match: '\\b(implement|code|coding|program|refactor|debug|fix|bug|build|develop|tdd|migrat\\w*|deploy)\\b',
        targets: [
          { model: 'deepseek-v4-pro' },
          { model: 'glm-5.2' },
        ],
      },
      {
        note: 'research / reading / analysis tasks',
        match: '\\b(research|search|investigat\\w*|explore|survey|review|analy[sz]\\w*|summar\\w*|docs?|document\\w*|read|find|lookup|collect|gather|outline|verif\\w*|translat\\w*)\\b',
        targets: [
          { model: 'DeepSeek-V4-Flash' },
          { model: 'glm-5.2' },
        ],
      },
    ]),
    /**
     * Ordered role rules, checked BEFORE `routes` when a `[role:name]` tag
     * is present. Empty by default: roles are opt-in, so a role tag with no
     * matching configured role simply falls through to keyword routing.
     */
    roles: z.array(RoleRule).default([]),
    /** Honor a `[model:provider/model]` tag in the label/prompt (default true). */
    respectExplicit: z.boolean().default(true),
    /** Shared route for tasks matching no rule; empty model keeps the inherited route. */
    unmatchedProvider: z.string().default(''),
    unmatchedModel: z.string().default(''),
  }).default({}).volatile(),
  failover: z.object({
    enabled: z.boolean().default(true),
    /** Provider route whose streaming calls are guarded by the fallback chain. */
    primaryProvider: z.string().default('deepseek-v4-pro'),
    /** Ordered fallback chain, tried after the primary fails before emitting. */
    fallbacks: z.array(z.object({
      provider: z.string().min(1),
      model: z.string().min(1),
    })).default([
      { provider: 'deepseek-v4-flash', model: 'DeepSeek-V4-Flash' },
      { provider: 'glm-5-2', model: 'glm-5.2' },
      { provider: 'kimi-2-6', model: 'kimi-k2.6' },
    ]),
  }).default({}).volatile(),
  /**
   * Official-model scheduling: DSH's own provider routes (`deepseek-official`
   * API key, `deepseek-account` account login) as an automatic second tier
   * behind the local candidates.
   */
  official: z.object({
    /** Bring the official models into unified scheduling. */
    enabled: z.boolean().default(true),
    /** Official model ids auto-appended as fallbacks (order = priority). */
    fallbackModels: z.array(z.string().min(1)).default(['deepseek-v4-pro', 'deepseek-flash']),
    /** Official account balance pre-check: true = skip the whole official account route when it is out of balance. */
    requireBalance: z.boolean().default(true),
  }).default({}).volatile(),
})

/** Plain text carried by one message's content blocks. */
function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (block !== undefined && block !== null && block.type === 'text' && typeof block.text === 'string') {
      out += block.text + '\n'
    }
  }
  return out
}

function isServerFailure(f) {
  if (!f) return false
  const s = f.status
  return s === undefined || s === null || s >= 500
}

function isErrorFinish(chunk) {
  return chunk !== undefined && chunk !== null
    && chunk.type === 'finish'
    && chunk.reason !== undefined
    && chunk.reason.kind === 'error'
}

/**
 * `[model:provider/model]` or `[model:model]` — an explicit per-subagent
 * model pin, matched before every other routing tier.
 */
const EXPLICIT_MODEL_TAG = /\[model\s*:\s*([A-Za-z0-9._-]+(?:\s*\/\s*[A-Za-z0-9._-]+)?)\]/i

/** `[role:name]` — a team-role tag, matched before keyword routes. */
const ROLE_TAG = /\[role\s*:\s*([A-Za-z0-9_-]+)\]/i

/** Parse an explicit model tag into a candidate target, or null. */
function parseExplicitModel(text) {
  const m = EXPLICIT_MODEL_TAG.exec(text)
  if (m === null) return null
  const raw = m[1].trim()
  const slash = raw.indexOf('/')
  if (slash === -1) return { provider: '', model: raw }
  const provider = raw.slice(0, slash).trim()
  const model = raw.slice(slash + 1).trim()
  return { provider, model: model === '' ? null : model }
}

/** Parse a role tag into its lower-cased role name, or null. */
function parseRole(text) {
  const m = ROLE_TAG.exec(text)
  return m === null ? null : m[1].trim().toLowerCase()
}

export function apply(ctx, config) {
  // `routing`, `failover`, and `official` are volatile branches: the loader
  // keeps their resolved value live and settings-form edits apply in place
  // (the plugin is NOT restarted), so every consumer re-reads them at
  // decision time.
  const readBranch = (value, fallback) => {
    if (value !== undefined && value !== null && typeof value.get === 'function') {
      const resolved = value.get()
      return resolved === undefined || resolved === null ? fallback : resolved
    }
    return value === undefined || value === null ? fallback : value
  }

  // ---- ordered rules, recompiled whenever the live routing changes -------

  function compile() {
    const routing = readBranch(config.routing, {})
    const official = readBranch(config.official, {})
    const compiledRoutes = []
    if (routing.enabled !== false) {
      let routeIndex = 0
      for (const rule of routing.routes ?? []) {
        let match
        try {
          match = new RegExp(rule.match, 'i')
        } catch (error) {
          ctx.logger.warn(`model-dispatcher: skipping route ${JSON.stringify(rule)} — invalid RegExp: ${String(error)}`)
          continue
        }
        compiledRoutes.push({ id: 'route:' + routeIndex, note: rule.note, match, strategy: rule.strategy ?? 'round-robin', targets: rule.targets ?? [] })
        routeIndex += 1
      }
    }
    const compiledRoles = []
    if (routing.enabled !== false) {
      for (const rule of routing.roles ?? []) {
        const role = typeof rule.role === 'string' ? rule.role.trim() : ''
        if (role === '') {
          ctx.logger.warn('model-dispatcher: skipping role rule with empty role name')
          continue
        }
        compiledRoles.push({ id: 'role:' + role.toLowerCase(), role, note: rule.note ?? '', strategy: rule.strategy ?? 'round-robin', targets: rule.targets ?? [] })
      }
    }
    return {
      // The key covers every volatile branch: a live edit of routing OR
      // official recompiles the rules and triggers a refresh (ensureState).
      key: JSON.stringify({ routing, official }),
      official,
      routes: compiledRoutes,
      roles: compiledRoles,
      respectExplicit: routing.respectExplicit !== false,
      unmatchedTarget: typeof routing.unmatchedModel === 'string' && routing.unmatchedModel !== ''
        ? { provider: routing.unmatchedProvider ?? '', model: routing.unmatchedModel }
        : null,
    }
  }

  /** Current compiled rules; pure — callers compare `key` to detect live edits. */
  let compiledCache = null
  function compiledNow() {
    const next = compile()
    if (compiledCache !== null && compiledCache.key === next.key) return compiledCache
    compiledCache = next
    return next
  }

  // ---- the machine's model inventory, rescanned on provider changes ----

  let state = null
  let refreshChain = Promise.resolve()
  let lastSummary = ''

  function resolveTarget(byProvider, byModel, target) {
    if (target === undefined || target === null || typeof target.model !== 'string' || target.model === '') return null
    const provider = typeof target.provider === 'string' ? target.provider : ''
    if (provider !== '') {
      // A named provider is explicit: resolve only on it. Never guess a
      // different provider that merely lists the same model id — one that
      // lists a model cannot always serve it.
      const models = byProvider.get(provider)
      return models !== undefined && models.has(target.model) ? { provider, model: target.model } : null
    }
    // An unnamed target searches across providers. Prefer the provider
    // named after the model (single-model gateway convention), then the
    // first registered provider offering the id.
    const sameName = byProvider.get(target.model)
    if (sameName !== undefined && sameName.has(target.model)) return { provider: target.model, model: target.model }
    const alt = byModel.get(target.model)
    return alt === undefined ? null : { provider: alt, model: target.model }
  }

  /** Resolve every available candidate, in configured order, de-duplicated. */
  function resolveAllTargets(byProvider, byModel, targets) {
    const out = []
    const seen = new Set()
    for (const target of targets ?? []) {
      const resolved = resolveTarget(byProvider, byModel, target)
      if (resolved === null) continue
      const key = resolved.provider + '\u0000' + resolved.model
      if (seen.has(key)) continue
      seen.add(key)
      out.push(resolved)
    }
    return out
  }

  // ---- official models: account-route availability --------------------

  /**
   * Cross-CONFIG runtime state (deliberately NOT part of compile()):
   * whether the official ACCOUNT route is usable. 'unknown' = not
   * probeable — keep the official candidates alive, never over-kill;
   * 'ready' = signed in with a positive balance; 'dead' = signed out,
   * zero balance, or account-level quota.
   */
  let officialAccountUsable = 'unknown'

  /**
   * Probe the official account through the optional `deepseekAccount`
   * service injection. Never throws: a missing service or a failed probe
   * reports 'unknown' — a failure never becomes a zero balance.
   */
  async function checkOfficialAccount() {
    try {
      const account = typeof ctx.get === 'function' ? ctx.get('deepseekAccount') : undefined
      if (account === undefined || account === null) return 'unknown'
      const accountState = await account.getState()
      if (accountState.status !== 'credential-stored') return 'dead'
      const balance = await account.getBalance({
        version: '1.8.0',
        locale: 'zh-CN',
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      })
      // A null balance is a definitive no-account; a FAILED probe is a
      // network / server error and must not read as a zero balance.
      if (balance === null) return 'dead'
      if (balance.status === 'failed') return 'unknown'
      const wallets = [...balance.value, ...balance.bonusWallets]
      return wallets.some((wallet) => Number(wallet.balance) > 0) ? 'ready' : 'dead'
    } catch {
      return 'unknown'
    }
  }

  /** Set the official account status, logging every transition; true when it changed. */
  function setOfficialAccountUsable(next, reason) {
    const previous = officialAccountUsable
    officialAccountUsable = next
    if (next !== previous) {
      ctx.logger.info(`model-dispatcher: official account ${next} (${reason})`)
    }
    return next !== previous
  }

  /**
   * Re-probe the official account asynchronously (chained, so concurrent
   * triggers coalesce) and refresh the inventory when the status flips.
   * It never blocks a rebuild: until it answers, the account stays
   * 'unknown' and official candidates remain schedulable.
   */
  let officialStatusChain = Promise.resolve()
  function refreshOfficialStatus(reason) {
    officialStatusChain = officialStatusChain.then(async () => {
      const next = await checkOfficialAccount()
      if (setOfficialAccountUsable(next, reason)) void refresh()
    }).catch((error) => {
      ctx.logger.warn(`model-dispatcher: official account check failed: ${String(error)}`)
    })
    return officialStatusChain
  }

  // Account lifecycle flips the state directly; a credential edit
  // warrants a fresh balance probe. (All three are broadcast events.)
  ctx.on('deepseek-account/signed-out', () => {
    setOfficialAccountUsable('dead', 'signed-out')
    void refresh()
  })
  ctx.on('deepseek-account/session-expired', () => {
    setOfficialAccountUsable('dead', 'session-expired')
    void refresh()
  })
  ctx.on('credentials/record-updated', () => {
    void refreshOfficialStatus('credentials-updated')
  })

  /** Remove a whole provider from an inventory (both lookup maps). */
  function dropProvider(byProvider, byModel, provider) {
    if (!byProvider.delete(provider)) return false
    for (const [model, pid] of byModel) {
      if (pid === provider) byModel.delete(model)
    }
    return true
  }

  // ---- round-robin rotation across a rule's available models ---------

  const rrCounters = new Map()

  /** Pick the next model of a round-robin rotation; the counter wraps around. */
  function rrPick(id, available) {
    if (available.length === 0) return null
    const i = rrCounters.get(id) ?? 0
    rrCounters.set(id, i + 1)
    return available[i % available.length]
  }

  /** Format one resolved rule for the startup/demote summary log. */
  function summarizeRule(label, rule) {
    if (rule.route === null) return `${label} -> SKIPPED`
    if (rule.strategy === 'round-robin') {
      return `${label} -> [${rule.available.map(r => r.provider + '/' + r.model).join(', ')}]`
    }
    return `${label} -> ${rule.route.provider}/${rule.route.model}`
  }

  /** Resolve every rule, role, and the shared unmatched target against an inventory. */
  function applyResolution(byProvider, byModel) {
    const compiled = compiledNow()
    // Official fallback pool — shared by every rule and role under the
    // same inventory (identical content by construction). Each entry NAMES
    // its provider, so a local route sharing the model id (deepseek-v4-pro
    // is also a local gateway name) can never satisfy an official entry.
    const officialFallback = []
    if (compiled.official.enabled !== false) {
      const fallbackModels = Array.isArray(compiled.official.fallbackModels)
        ? compiled.official.fallbackModels
        : DEFAULT_OFFICIAL_FALLBACK_MODELS
      for (const model of fallbackModels) {
        if (typeof model !== 'string' || model === '') continue
        for (const pid of OFFICIAL_PROVIDER_ORDER) {
          if (byProvider.get(pid)?.has(model)) officialFallback.push({ provider: pid, model })
        }
      }
    }
    const rules = compiled.routes.map(rule => {
      const available = resolveAllTargets(byProvider, byModel, rule.targets)
      return { id: rule.id, note: rule.note, match: rule.match, strategy: rule.strategy, available, officialFallback, route: available[0] ?? null }
    })
    const roles = compiled.roles.map(rule => {
      const available = resolveAllTargets(byProvider, byModel, rule.targets)
      return { id: rule.id, role: rule.role, note: rule.note, strategy: rule.strategy, available, officialFallback, route: available[0] ?? null }
    })
    const unmatched = compiled.unmatchedTarget === null ? null : resolveTarget(byProvider, byModel, compiled.unmatchedTarget)
    const summary = rules
      .map(rule => summarizeRule(rule.note || 'rule', rule))
      .concat(roles.map(rule => summarizeRule('role:' + rule.role, rule)))
      .concat(unmatched === null ? [] : [`unmatched -> ${unmatched.provider}/${unmatched.model}`])
      .concat(officialFallback.length === 0 ? [] : [`official fallback: [${officialFallback.map(r => r.provider + '/' + r.model).join(', ')}]`])
      .join('; ')
    return { rules, roles, unmatched, officialFallback, summary, key: compiled.key }
  }

  async function rebuild() {
    const byProvider = new Map()
    const byModel = new Map()
    for (const info of ctx.llm.listProviders()) {
      try {
        for (const model of await ctx.llm.listModels(info.id)) {
          let ids = byProvider.get(info.id)
          if (ids === undefined) {
            ids = new Set()
            byProvider.set(info.id, ids)
          }
          ids.add(model.id)
          if (!byModel.has(model.id)) byModel.set(model.id, info.id)
        }
      } catch { /* provider currently unavailable: skipped */ }
    }

    // Official-availability gating (config branch + live account status):
    // an 'unknown' probe keeps the official routes in — never over-kill.
    const official = compiledNow().official
    if (official.enabled === false) {
      const droppedKey = dropProvider(byProvider, byModel, 'deepseek-official')
      const droppedAccount = dropProvider(byProvider, byModel, 'deepseek-account')
      if (droppedKey || droppedAccount) {
        ctx.logger.info('model-dispatcher: official models disabled; official providers removed')
      }
    } else if (official.requireBalance !== false && officialAccountUsable === 'dead') {
      // Out of balance / signed out: skip the whole official ACCOUNT route
      // in one batch — never try its models one by one. The key route is
      // untouched: with no key configured its model list is empty anyway.
      if (dropProvider(byProvider, byModel, 'deepseek-account')) {
        ctx.logger.info('model-dispatcher: official account skipped (no balance or signed out)')
      }
    }

    const resolved = applyResolution(byProvider, byModel)
    state = { byProvider, byModel, rules: resolved.rules, roles: resolved.roles, unmatched: resolved.unmatched, officialFallback: resolved.officialFallback, key: resolved.key }
    if (resolved.summary !== lastSummary) {
      ctx.logger.info(`model-dispatcher: ${byProvider.size} providers; ${resolved.summary}`)
      lastSummary = resolved.summary
    }
  }

  /**
   * Drop a route (or a whole provider) from the live inventory after a
   * definitive cannot-serve failure, so later children fall to the next
   * candidate. Transient failures never call this; the next model scan
   * (provider/model change or restart) restores the demoted route.
   */
  function demote(provider, model) {
    if (state === null) return
    if (model === undefined) {
      if (!state.byProvider.has(provider)) return
      state.byProvider.delete(provider)
      for (const [mid, pid] of state.byModel) {
        if (pid === provider) state.byModel.delete(mid)
      }
    } else {
      const models = state.byProvider.get(provider)
      if (models === undefined || !models.delete(model)) return
      if (state.byModel.get(model) === provider) state.byModel.delete(model)
    }
    const resolved = applyResolution(state.byProvider, state.byModel)
    state = { byProvider: state.byProvider, byModel: state.byModel, rules: resolved.rules, roles: resolved.roles, unmatched: resolved.unmatched, officialFallback: resolved.officialFallback, key: resolved.key }
    if (resolved.summary !== lastSummary) {
      ctx.logger.info(`model-dispatcher: demoted after definitive failure; ${resolved.summary}`)
      lastSummary = resolved.summary
    }
  }

  // Observe definitive cannot-serve failures without owning recovery: the
  // failing attempt itself cannot switch models (its selection is fixed at
  // step preparation), but the demotion heals every later child.
  // NO_ADAPTER demotes the whole provider; the model-level codes demote the
  // provider+model pair (the provider may serve its other models fine).
  // OFFICIAL routes are the exception: a quota condition there is route- or
  // account-level, so the whole official route drops in one cut instead of
  // being retried model by model.
  const DEFINITIVE_MODEL_FAILURES = new Set(['UNKNOWN_MODEL', 'ACCOUNT_QUOTA'])
  ctx.on('agent/request-error', async (payload, next) => {
    const failure = payload.failure
    if (failure !== undefined && payload.provider !== undefined) {
      if (failure.code === 'NO_ADAPTER') {
        demote(payload.provider, undefined)
      } else if (failure.code === 'QUOTA' && payload.provider === 'deepseek-official') {
        // The API-key balance is key-level: demote the whole key route.
        demote(payload.provider, undefined)
      } else if (failure.code === 'ACCOUNT_QUOTA' && OFFICIAL_PROVIDERS.has(payload.provider)) {
        // An official route's account entitlement is route-level: demote
        // the whole official provider in one cut.
        demote(payload.provider, undefined)
        if (payload.provider === 'deepseek-account') {
          // The account itself is out of quota: mark it dead so the whole
          // official account batch is skipped, not retried model by model.
          setOfficialAccountUsable('dead', 'account quota')
        }
      } else if (DEFINITIVE_MODEL_FAILURES.has(failure.code)) {
        const model = payload.agent?.session?.requestHeader()?.config?.model
        if (typeof model === 'string' && model !== '') demote(payload.provider, model)
      }
    }
    return next()
  })

  function refresh() {
    refreshChain = refreshChain.then(rebuild).catch((error) => {
      ctx.logger.warn(`model-dispatcher: model scan failed: ${String(error)}`)
    })
    return refreshChain
  }

  ctx.on('llm/adapters-updated', () => { void refresh() })
  ctx.on('llm/models-updated', () => { void refresh() })

  /** Refresh when no inventory exists yet or a live branch (routing / official) changed. */
  async function ensureState() {
    const compiled = compiledNow()
    if (state === null || state.key !== compiled.key) await refresh()
  }

  // Warm the inventory at startup so rule resolution is logged early and the
  // first routed child does not pay the scan. The official account probe
  // runs alongside (asynchronous): until it answers, the account stays
  // 'unknown' and official candidates remain schedulable.
  void refresh()
  void refreshOfficialStatus('startup')

  // ---- 1. task routing for delegated children -------------------------

  // Registered unconditionally: rules are read live, so an edited (or emptied)
  // routing branch takes effect on the next child without a plugin restart.
  ctx.on('agent/created', async (payload) => {
      const agent = payload.agent
      const session = agent.session
      // Root conversations (sessions without a parent) are never rerouted.
      if (session.header.parentSession === undefined) return

      await ensureState()
      const current = state
      if (current === null) return

      const choose = (route) => {
        if (route === null || route === undefined) return
        agent.model.select({ provider: route.provider, model: route.model })
        ctx.logger.info(`model-dispatcher: routed subagent -> ${route.provider}/${route.model}`)
      }

      // Pick a model for one matched rule according to its strategy: the
      // LOCAL pool while it has any candidate; the official fallback pool
      // only after the local pool has dropped out entirely.
      const pickForRule = (rule) => {
        const pool = rule.available.length > 0 ? rule.available : (rule.officialFallback ?? [])
        if (pool.length === 0) return null
        return rule.strategy === 'round-robin' ? rrPick(rule.id, pool) : pool[0]
      }

      // Full routing decision for one text, in precedence order:
      // explicit tag → role tag → keyword route → unmatched.
      const compiled = compiledNow()
      const decide = (text) => {
        // 1. explicit per-subagent model tag
        if (compiled.respectExplicit) {
          const explicit = parseExplicitModel(text)
          if (explicit !== null && explicit.model !== null) {
            const resolved = resolveTarget(current.byProvider, current.byModel, explicit)
            if (resolved !== null) return resolved
            ctx.logger.warn(`model-dispatcher: explicit tag ${explicit.provider === '' ? '' : explicit.provider + '/'}${explicit.model} not registered here; falling through`)
          }
        }
        // 2. team-role tag
        const role = parseRole(text)
        if (role !== null) {
          for (const rule of current.roles) {
            if (rule.role.toLowerCase() === role) {
              const picked = pickForRule(rule)
              if (picked !== null) return picked
              ctx.logger.warn(`model-dispatcher: role ${role} resolved to no available candidate; falling through`)
              break
            }
          }
        }
        // 3. keyword routes — a rule participates when its text matches AND
        // it still has a usable candidate (local pool or official fallback).
        for (const rule of current.rules) {
          if (rule.match.test(text) && (rule.available.length > 0 || (rule.officialFallback ?? []).length > 0)) return pickForRule(rule)
        }
        // 4. unmatched
        return current.unmatched
      }

      // The child's durable descriptor carries the delegation label.
      let descriptor
      try {
        for (const event of session.snapshotEvents(session.inheritedEventCount)) {
          if (event.type === 'subagent/descriptor') {
            descriptor = event.data
            break
          }
        }
      } catch { /* fall through with no label */ }
      const label = descriptor !== undefined && typeof descriptor.label === 'string' ? descriptor.label : ''

      // Phase 1: the label alone is available before the task prompt arrives,
      // and agent/created listeners finish before the driver claims any input,
      // so a selection here decides the child's first model step.
      if (label !== '') {
        const route = decide(label)
        if (route !== null && route !== undefined) {
          choose(route)
          return
        }
      }

      // Phase 2: wait for the first inbox message (the task prompt). It is
      // dispatched synchronously before the driver wakes, so a selection here
      // still decides the child's first model step.
      const stop = agent.ctx.on('agent/inbox/inserted', (inserted) => {
        stop()
        choose(decide(label + '\n' + textOfContent(inserted.message.content)))
      })
  })

  // ---- 2. primary failover --------------------------------------------

  // The failover branch is volatile too: read it per stream so settings-form
  // edits apply to the next request without a plugin restart.
  ctx.on('llm/stream', async function* (options, next) {
    const failover = readBranch(config.failover, {})
    const official = readBranch(config.official, {})
    // Official candidates keep stream failover alive even when the
    // configured fallback chain is empty — but a disabled `failover`
    // branch turns the whole feature off, official tier included.
    const officialTier = failover.enabled !== false && official.enabled !== false
    const fallbacks = failover.enabled === false ? [] : (failover.fallbacks ?? [])
    const primaryProvider = typeof failover.primaryProvider === 'string' && failover.primaryProvider !== ''
      ? failover.primaryProvider
      : null
    if ((!officialTier && fallbacks.length === 0) || primaryProvider === null || options.provider !== primaryProvider) {
      yield* next()
      return
    }

    let yielded = false
    let primaryError = null

    for await (const chunk of next()) {
      if (isErrorFinish(chunk) && !yielded && isServerFailure(chunk.reason.failure)) {
        primaryError = chunk
        break
      }
      yield chunk
      yielded = true
    }

    if (primaryError === null) return

    const f = primaryError.reason.failure
    ctx.logger.warn(`model-dispatcher: primary ${primaryProvider} failed (status=${f.status}, code=${f.code}); failing over`)

    await ensureState()
    // Official fallback tier, appended AFTER the configured chain. Each
    // model resolves on the official routes by NAMED provider, so a local
    // route sharing the model id cannot shadow the official one.
    let chain = fallbacks
    if (officialTier && state !== null) {
      const seen = new Set(fallbacks.map(fb => `${fb.provider}\u0000${fb.model}`))
      const officialModels = Array.isArray(official.fallbackModels)
        ? official.fallbackModels
        : DEFAULT_OFFICIAL_FALLBACK_MODELS
      const additions = []
      for (const model of officialModels) {
        if (typeof model !== 'string' || model === '') continue
        for (const pid of OFFICIAL_PROVIDER_ORDER) {
          const resolved = resolveTarget(state.byProvider, state.byModel, { provider: pid, model })
          if (resolved === null) continue
          const key = `${resolved.provider}\u0000${resolved.model}`
          if (seen.has(key)) continue
          seen.add(key)
          additions.push(resolved)
        }
      }
      if (additions.length > 0) chain = fallbacks.concat(additions)
    }
    for (const fb of chain) {
      const resolved = state === null ? null : resolveTarget(state.byProvider, state.byModel, fb)
      if (resolved === null) {
        ctx.logger.warn(`model-dispatcher: fallback not registered here, skipped -> ${fb.provider}/${fb.model}`)
        continue
      }
      let cleanFail = false
      let emitted = false
      try {
        const fbOptions = { ...options, provider: resolved.provider, model: resolved.model }
        for await (const chunk of ctx.llm.stream(fbOptions)) {
          if (isErrorFinish(chunk) && !emitted) {
            cleanFail = true
            break
          }
          yield chunk
          emitted = true
        }
      } catch (err) {
        if (emitted) throw err
        cleanFail = true
      }
      if (!cleanFail) {
        ctx.logger.info(`model-dispatcher: fallback OK -> ${resolved.provider}/${resolved.model}`)
        return
      }
      ctx.logger.warn(`model-dispatcher: fallback failed -> ${resolved.provider}/${resolved.model}`)
    }

    yield primaryError
  })
}
