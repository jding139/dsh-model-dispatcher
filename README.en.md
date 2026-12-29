# DSH Model Dispatcher (dsh-model-dispatcher)

> Designed by Jim Ding

A DSH (DeepSeek Harness) host plugin that **dispatches parallel subagent tasks to different models by task type or team role**, letting several models collaborate on your work, with primary-route failover included. It also lets you route by team role with a `[role:name]` tag, pin a single subagent to an exact model with a `[model:model]` tag, and round-robin several models within one rule/role. It turns the personal `model-failover` profile script into an installable, configurable standard plugin.

## What it does

**1. Task routing** — every child session spawned by `subagent` / `subagent_fork` / `workflow` gets its model chosen by task type:

- Matched against the delegation **description** (the `subagent` tool's `description` argument, the child's creation label) and the task's first prompt;
- Rules in `routing.routes` are tried in order (case-insensitive regular expressions); **the first hit wins**;
- Each rule carries an ordered candidate list (`targets`): the plugin automatically scans every registered provider on this machine (remote gateways and local models alike) and picks the **first candidate that actually exists here**, recorded through the official `agent.model.select()` so the child's **very first model step** already uses it;
- Model changes apply live (`llm/adapters-updated` / `llm/models-updated`) — newly configured models are picked up without a restart;
- Candidate resolution: a target that **names a provider resolves only on that provider** (never a different provider that merely lists the same model id — listing does not imply serving); an **unnamed target searches all providers by model id**, preferring the provider named after the model (the single-model gateway convention). **Default candidates are unnamed, so they match by model id regardless of how the provider route is named**;
- Rules whose candidates all resolve to nothing are **skipped with a warning** and the child keeps its inherited route — the plugin never fails a task because of routing;
- The root conversation agent is never touched.

On top of keyword rules, two **structured tags** (written by the delegating agent into the task `description` / first prompt) bring routing closer to the agent-team mental model:

- **Team-role routing `[role:name]`** — define `planner` / `coder` / `reviewer` / `researcher` roles and their candidate chains in `routing.roles`, then tag a delegation with `[role:coder]` to route it by role, **checked before keyword rules**; an unknown or unavailable role falls through to keyword routing, never an error;
- **Exact model pin `[model:model]`** (or `[model:provider/model]`) — pins that child to an exact model (resolved against the live inventory), the equivalent of DSH's native per-subagent model choice, coexisting with keyword/role routing; an unavailable tag warns and falls through to the next tier;
- **Round-robin `strategy: round-robin`** — a rule/role can carry several candidate models and rotate consecutive subagents across them (1st → 1st model, 2nd → 2nd, … wrapping around), spreading load over same-purpose models.

Default rules (ready to use, editable in Settings):

| Rule | Example keywords | Candidates (in order) |
|---|---|---|
| Code / implementation | implement, code, refactor, debug, fix, build, tdd, deploy… | `deepseek-v4-pro` → `glm-5.2` |
| Research / reading | research, search, review, analyze, docs, find, verify… | `DeepSeek-V4-Flash` → `glm-5.2` |

> Colleagues without these models just edit the candidates to their own — candidates match by **model id** (no provider name needed), so whatever a provider route is named, it is found; local Ollama models work the same way. A rule whose candidates are all missing is skipped, never an error.

**2. Failover** — inherited from the original `model-failover` plugin: when the primary provider (default `deepseek-v4-pro`) returns a 5xx error **before emitting anything**, the same request is retried on each model in `failover.fallbacks` (each fallback availability-checked; unavailable ones are skipped); non-5xx failures and successful calls pass through unchanged.

**DSH version requirement**: ≥ 0.2.2-rc.5 (package.json `engines.dsh`; older installs are rejected at installation time).

## Install

Local directory: share the `dsh-model-dispatcher/` folder, then in DSH open **Plugins** > **Add plugin** and pick the directory (or have the assistant run `plugin_manager` `install_bundle` with its absolute path). For npm / market distribution the manifest (`files`, `exports`, `peerDependencies`) is publish-ready; `npm publish` is enough.

Dependency: `@deepseek-ai/schemastery` — shipped with DSH, nothing to install.

## Configuration

All fields have defaults and are editable in **Settings** after installation. See `README.md` (Chinese) for the full annotated example; in short:

- `routing.enabled` — turn task routing off;
- `routing.routes[]` — ordered `{ note, match, strategy?, targets }` rules; `match` is a RegExp source string (no delimiters) compiled with the `i` flag (invalid expressions are skipped with a warning); `targets` is an ordered candidate list of `{ provider?, model }` — by default only `model` is given, searched across all providers (same-named provider preferred), so provider-route naming never matters; a named provider resolves only on it; `strategy` is `first` (default) or `round-robin`;
- `routing.unmatchedProvider` / `unmatchedModel` — shared route for tasks matching no rule (empty = keep the inherited route);
- `routing.roles[]` — ordered `{ role, note?, strategy?, targets }` team-role rules matched by a `[role:name]` tag (case-insensitive), checked before `routes`; default empty; `strategy` is `first` (default) or `round-robin`;
- `routing.respectExplicit` — honor a `[model:model]` / `[model:provider/model]` tag (default true);
- `failover.enabled` / `failover.primaryProvider` / `failover.fallbacks[]` — the 5xx failover chain, each fallback availability-checked.

### Round-robin strategy

`routes` and `roles` both accept `strategy`:

- **`first`** (default) — fallback semantics: use the first available candidate; the others are only fallbacks.
- **`round-robin`** — rotation semantics: consecutive subagents of the same rule/role use the 1st, 2nd, 3rd… available candidate in order, wrapping back to the first.

Example — a `coder` role rotating across three models:

```yaml
roles:
  - role: coder
    strategy: round-robin
    targets:
      - { model: deepseek-v4-pro }
      - { model: glm-5.2 }
      - { model: qwen3-coder }
```

1st `[role:coder]` child → `deepseek-v4-pro`, 2nd → `glm-5.2`, 3rd → `qwen3-coder`, 4th → back to `deepseek-v4-pro`, and so on. Rotation only runs over **available** candidates (a model demoted by failure self-healing drops out until restored); each rule/role keeps its own counter; the counter is in-memory and **resets on restart**.

## Semantics and limits

"Automatic adaptation" has three layers — understanding the boundary matters:

1. **Scan** — every model registered on this machine (remote gateways, official paid models, local models alike) is discovered automatically: loaded at startup, refreshed live on provider/model changes, rebuilt after a restart;
2. **Resolve** — rule candidates settle onto what actually exists here: candidates give only a **model id** by default and are searched across all providers (preferring the one named after the model, then registration order), so however a provider route is named it is found; an explicitly named provider resolves strictly on it;
3. **Use** — **only models listed in a rule's candidates are ever selected**. A newly configured model enters the inventory automatically, but to be used it must be added to some rule's candidates (this is the boundary of the no-capability-guessing principle — task types are never auto-assigned to new models).

Further boundaries:

- Routing happens between child creation and its first step: the creation label is matched first; if it matches nothing, the first task message (dispatched synchronously before the driver wakes) is matched, still in time for the first model step.
- Unresolvable candidates and rules are skipped, and the plugin never fails a task because of routing.
- **Failure self-healing**: when a candidate fails a request with a definitive cannot-serve code (`NO_ADAPTER` provider unregistered, `UNKNOWN_MODEL` model not served, `ACCOUNT_QUOTA` the account is not entitled to the model), it is temporarily removed from the inventory (restored on the next model scan or restart), so **later tasks fall to the next candidate automatically**; transient failures (rate limits, usage quotas, 5xx) never demote.
- Target providers must be registered in your DSH (Settings > Models custom routes); models not registered in DSH (for example a local Ollama without a configured route) are outside the scan.
- Code changes to an installed plugin need a DSH restart; configuration changes and model-inventory changes apply immediately.
- The `[role:name]` and `[model:model]` tags use **bracket syntax only** (e.g. `[role:coder]`, `[model:glm-5.2]`, `[model:my-gateway/qwen3-coder]`) to avoid false matches in ordinary prose; both are case-insensitive and may appear anywhere in the description or first prompt.
- Tag precedence (highest first): **exact `[model:…]` > role `[role:…]` > keyword `routes` > `unmatched`**. An unavailable exact tag warns and falls through to the next tier instead of failing the task.
- The round-robin strategy applies only to the rule/role that matched: `round-robin` rotates across currently-available candidates, `first` keeps taking the first. Counters are per-rule/per-role, in-memory, and reset on restart.

## Verification (1.4.0)

Verified live on DSH Desktop (desktop profile, DSH 0.2.2-rc.5):

- Code-type subagents ("Implement ...") ran on the gateway `deepseek-v4-pro`; research-type ("Research ...") ran on `DeepSeek-V4-Flash`; the root conversation model was untouched;
- The machine scan found 9 providers (4 custom gateway routes, the official paid `deepseek-account`, and 4 third-party plugin routes) — official paid models included;
- Adaptation: candidates matched by model id across providers (same-named provider preferred); a candidate naming an absent provider was correctly skipped; a rule with no resolvable candidate was skipped and the child completed on the inherited route;
- **Failure self-healing test**: pointing the code rule's first candidate at a registered-but-unauthorized route (`deepseek-account`/`deepseek-v4-pro`) — the first task failed (observed failure code `ACCOUNT_QUOTA`/402), the route was auto-demoted, and **the next identical task fell to the next candidate and completed normally**, with no manual intervention;
- As of 1.4.0, default candidates name no provider (model id only), so **however a provider route is named, matching is unaffected**;
- The failover path is line-for-line equivalent to the original `model-failover` plus fallback availability checks.

## Changes in 1.5.0

On top of 1.4.0's keyword routing + failover, two optional, backward-compatible capabilities move the plugin closer to agent-team collaboration:

1. **Team-role routing** (`routing.roles`) — route by a `[role:name]` tag, checked before keyword rules;
2. **Exact model pin** (`routing.respectExplicit`) — pin one subagent to a `[model:model]` / `[model:provider/model]` tag, coexisting with keyword/role routing.

> ⚠️ A **DSH restart** is required for this code change to take effect (config-only changes still apply immediately). The code is syntax-checked, but the feature-level regression (role tag, exact tag, fallback precedence) has not yet been re-verified live after restart — re-verify as needed.

## Changes in 1.6.0

1. **Round-robin rotation** — `routes` and `roles` rules gain a `strategy` field; `round-robin` rotates consecutive subagents across a rule's available candidates (default `first`);
2. **Expanded configuration docs** — a detailed "Configuration" section covering how to make it effective and the round-robin strategy.

> ⚠️ A **DSH restart** is required for this code change (config-only changes apply immediately). The round-robin regression (rotation, demoted-model dropout, reset-on-restart) has not yet been re-verified live after restart — re-verify as needed.

## Changes in 1.6.1

1. **Round-robin is now the default** — the `strategy` field defaults to `round-robin` instead of `first`, so multiple candidates rotate automatically; only an explicit `strategy: first` keeps the fixed first-candidate (fallback) behavior.

> ⚠️ Behavior change: after upgrading to 1.6.1, rules that relied on the default `first` (fixed first candidate) will rotate instead. Add `strategy: first` explicitly to keep the old behavior.

## Changes in 1.7.0

1. **Graphical configuration form** — the bundle's detail page (Settings → Plugins → DSH Model Dispatcher) now renders a form that edits `routing` + `failover` as JSON, applying immediately on save without a restart; no more hand-editing `cordis.patch.yml`;
2. **Live configuration (volatile)** — `routing` and `failover` are declared `.volatile()`: the plugin re-reads each branch at decision time, so a form save recompiles the rules instantly, with neither a DSH restart nor a plugin reload;
3. Implementation: a new `client.js` (web client half) registers both official slots — `plugins.bundle.config` (inline form on the bundle page, own config scope) and `plugins.row.config` (the row's configure control, page-provided form); saves go through the standard DSH config channel with revision fencing and validation-refusal feedback.

> Note: the form edits only the `routing` and `failover` top-level keys; 1.6.x and earlier shipped no form (configuration was YAML-only). Configuration still persists in the profile's `cordis.patch.yml`; the form is just a graphical view of it.

## Changes in 1.8.0

1. **Official models** — DSH's official models (provider `deepseek-official` API-key route / `deepseek-account` account route; models `deepseek-v4-pro` and `deepseek-flash`) join unified scheduling alongside the local gateway models;
2. **Local first, official as fallback** — while ANY local candidate of a `routes`/`roles` rule is available, an official model is never chosen; once the rule's local candidates have ALL dropped out, the rule falls to the official fallback pool (default `deepseek-v4-pro`, `deepseek-flash`; the pool honors the same round-robin/first strategy). The pool is auto-appended — official models never need to be written into targets; a target that explicitly names an official provider/model (e.g. `{ provider: deepseek-official, model: deepseek-v4-pro }`) keeps working as configured and rotates with the rest (the unmatched shared route never falls back to official);
3. **Balance gating** — the official account route probes its balance first (`deepseekAccount.getBalance`): signed out, session expired, or a zero balance skips the ENTIRE official account batch in one cut (never retried model by model); a failed probe never over-kills — the status stays unknown, the candidates stay alive, and runtime errors back it up;
4. **Runtime batch skip** — a `QUOTA` failure on the official key route (the balance is key-level) or `ACCOUNT_QUOTA` on an official route demotes the whole provider in one cut, the account route also marked out of balance; re-login / a restored balance recovers automatically;
5. **Failover chain auto-appended** — available official models are appended after the configured failover chain (deduplicated by provider+model; official candidates resolve with named providers, so a same-named local route never shadows them);
6. New `official` config branch (volatile, live): `enabled` (default `true`), `fallbackModels` (default `['deepseek-v4-pro', 'deepseek-flash']`), `requireBalance` (default `true`);
7. Fix: `applyResolution` now threads the config key through, so an unchanged config no longer rescans the provider inventory on every decision (performance fix).

Example (Settings form or `cordis.patch.yml`):

```yaml
official:
  enabled: true
  fallbackModels: [deepseek-v4-pro, deepseek-flash]
  requireBalance: true
```

## License

MITNC-1.0
