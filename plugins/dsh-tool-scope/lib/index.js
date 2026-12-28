// dsh-tool-scope —— 按模式收窄全局工具可见性。
//
// 【解决什么问题】一轮模型请求里**工具定义占 67.8%**（实测 101 个 / 111.5K），
// 而其中一批工具在**当前模式下本来就调不动** —— 插件自己已经声明了模式门禁
// （旧 WebShell 残留、ctf、成果/记忆/留痕等只在对应历史模式可见），
// 非适用模式下调用会被硬拒绝。这些声明留在上下文里纯属白占。
//
// 【做法】用**宿主原生的 per-agent 工具过滤**（`agent.ctx.tools.restrict({deny})`，
// packages/core/tools/src/index.ts:1061）在会话创建时把不该出现的工具收掉。
// 参照 BreachWeave `pi-mcp-adapter` 的「别把全部声明塞进上下文」思路，
// 但落地形态更轻：不造代理层、不加新工具，直接复用宿主的可见性过滤。
//
// 【纪律】
//   · 通用规则镜像插件已有门禁；Pentest 额外按 RCE 交付边界收起不需要的能力；
//   · **只减不增**：从不 enable 任何东西，只在必要模式下 deny；
//   · 失败**必须可见**：restrict 抛错只 warn 并放行（宁可多带工具，不可悄悄改坏工具面）；
//   · 可关：config.enable 与逐规则开关，随时退回原状。
export const name = 'dsh-tool-scope'

/** 需要 tools 服务（读全局工具清单 + 在 agent scope 下挂过滤）；agents 用于工具热变更时找回存活 Agent。 */
export const inject = {
  tools: { required: true },
  agents: { required: false },
  agentPresets: { required: false },
  sessionProjections: { required: false },
  sakerTaskScenario: { required: false },
  sakerSceneContext: { required: false },
}

import { defineTool } from '@deepseek-ai/dsh-tools'
import { computeDeny, computeScenarioDeny, enabledRules, matchByRule, RULES } from './rules.js'
import { PACKS, deferredPackTools, enabledPacks, findPack, packsForMode, packTools } from './packs.js'

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文
 * @param {{ enable?: boolean, rules?: Record<string, boolean>, log?: boolean }} config - 插件配置
 */
export function apply(ctx, config = {}) {
  const enable = config.enable !== false
  const rules = enabledRules(config.rules)
  const packs = enabledPacks(config.packs)
  const verbose = config.log !== false

  /** agentId -> { baseDispose, packDisposers, mode }（agent 销毁时必须全部释放）。 */
  const states = new Map()

  /**
   * 一次输出两路：`ctx.logger.info`（宿主日志）与 `console.log`（进程 stdout）。
   *
   * 为什么两路都要：实测宿主默认只把 warn 及以上送到 stderr，`logger.info` **不上屏** ——
   * 于是插件悄悄改了工具面，而用户在启动日志里看不到任何痕迹。
   * 「工具面变了」属于用户必须知情的事，所以额外走 console（与 ctf-observer 的做法一致）。
   */
  const say = (line) => {
    if (!verbose) return
    ctx.logger?.info?.('dsh-tool-scope: %s', line)
    console.log('[tool-scope] ' + line)
  }

  /** 读当前会话的模式 id；优先宿主当前投影，避免创建时冻结的 header 覆盖切换后的模式。 */
  const modeOf = (agent) => {
    const session = agent?.session
    let preset = ''
    try {
      const projected = ctx.agentPresets?.presetForSession?.(session)
      if (typeof projected === 'string' && projected) preset = projected
    } catch { /* 投影尚未就绪 */ }
    if (!preset) {
      try {
        const projected = ctx.sessionProjections?.snapshot?.(session)?.values?.agentPreset
        if (typeof projected === 'string' && projected) preset = projected
      } catch { /* 投影尚未就绪 */ }
    }
    if (!preset) {
      try {
        const id = ctx.agentPresets?.composedPreset?.(agent?.ctx)
        if (typeof id === 'string' && id) preset = id
      } catch { /* 组合未就绪 */ }
    }
    if (!preset) {
      const fallback = session?.mode || session?.header?.agentPreset
      preset = typeof fallback === 'string' ? fallback : ''
    }
    return preset
  }

  const refreshBase = (agent, state) => {
    const mode = modeOf(agent)
    const baseDeny = restrictableNames(computeDeny(mode, state.toolNames, rules), state.restrictable)
    const signature = JSON.stringify([mode, baseDeny])
    if (state.baseSignature === signature) return
    try { state.baseDispose?.() } catch { /* agent scope may already be gone */ }
    state.baseDispose = null
    state.baseSignature = signature
    state.mode = mode
    if (!baseDeny.length) return
    try {
      state.baseDispose = agent.ctx.tools.restrict({ deny: baseDeny })
      const byRule = matchByRule(state.toolNames, rules)
      const parts = []
      for (const [rid, names] of byRule) {
        const hit = names.filter((n) => baseDeny.includes(n))
        if (hit.length) parts.push(`${rid}×${hit.length}`)
      }
      say(`模式 ${mode || '(默认)'} 隐藏 ${baseDeny.length} 个工具（${parts.join(' ')}）`)
    } catch (error) {
      state.baseSignature = ''
      // 不静默：宁可多带工具，也不要把工具面改成半截。
      const msg = `restrict 失败（工具面保持原样）: ${String(error?.message ?? error)}`
      ctx.logger?.warn?.('dsh-tool-scope: %s', msg)
      console.error('[tool-scope] ' + msg)
    }
  }

  const knownTools = () => {
    try {
      // 无参 = 全局视图；插件的工具都注册在全局，正是 restrict 能过滤的那批。
      const tools = typeof ctx.tools.schemas === 'function' ? ctx.tools.schemas()
        : typeof ctx.tools.getAll === 'function' ? ctx.tools.getAll() : []
      return tools.map((s) => s.name)
    } catch (error) {
      const msg = `读取工具清单失败，跳过本轮收窄: ${String(error?.message ?? error)}`
      ctx.logger?.warn?.('dsh-tool-scope: %s', msg)
      console.error('[tool-scope] ' + msg)
      return []
    }
  }

  const restrictableNames = (names, known) => {
    const globals = known instanceof Set ? known : new Set(known)
    return [...new Set(names)].filter((name) => name !== 'run_code' && globals.has(name))
  }

  const restrictableTools = (agent) => {
    try {
      const view = agent?.ctx?.tools?.view?.(agent)
      if (view?.restrictableNames) return new Set(view.restrictableNames)
    } catch { /* older host has no restrictable-name view */ }
    return new Set(knownTools())
  }

  // 工具包要看当前 Agent 的完整可见面。Pentest 扫描器由 preset 注入，
  // 不一定出现在插件上下文的全局 schemas() 里；全局清单仍用于原有模式规则。
  const visibleTools = (agent) => {
    try {
      const scoped = agent?.ctx?.tools
      const service = scoped && (typeof scoped.schemas === 'function' || typeof scoped.getAll === 'function')
        ? scoped : ctx.tools
      const schemas = typeof service?.schemas === 'function' ? service.schemas(agent)
        : typeof service?.getAll === 'function' ? service.getAll(agent) : null
      if (Array.isArray(schemas)) return schemas.map((s) => s.name)
      return knownTools()
    } catch (error) {
      const msg = `读取 Agent 工具清单失败，工具包不可用: ${String(error?.message ?? error)}`
      ctx.logger?.warn?.('dsh-tool-scope: %s', msg)
      console.error('[tool-scope] ' + msg)
      return []
    }
  }

  const stateOf = (agent) => {
    if (!agent?.id) return null
    const current = states.get(agent.id)
    if (current) return current
    return bind(agent)
  }

  const scenarioOf = (agent) => {
    try {
      const value = ctx.sakerTaskScenario?.get?.(agent?.session?.id ?? agent?.id)
      return String(value || '')
    } catch {
      return ''
    }
  }

  const refreshScenario = (agent, state) => {
    const scenario = scenarioOf(agent)
    let knowledgeEnabled = false
    try { knowledgeEnabled = ctx.sakerSceneContext?.knowledgeEnabled?.(agent?.session?.id ?? agent?.id) === true; } catch { /* closed */ }
    const deny = restrictableNames(computeScenarioDeny(scenario, state.toolNames, { knowledgeEnabled }), state.restrictable)
    const signature = JSON.stringify([scenario, deny])
    if (state.scenarioSignature === signature) return
    try { state.scenarioDispose?.() } catch { /* agent scope may already be gone */ }
    state.scenarioDispose = null
    state.scenario = scenario
    state.scenarioSignature = ''
    if (!deny.length) {
      state.scenarioSignature = signature
      return
    }
    try {
      state.scenarioDispose = agent.ctx.tools.restrict({ deny })
      state.scenarioSignature = signature
      say(`场景 ${scenario} 隐藏 ${deny.length} 个另一场景工具（${deny.join(' ')}）`)
    } catch (error) {
      const msg = `场景工具收窄失败（保持可见）: ${String(error?.message ?? error)}`
      ctx.logger?.warn?.('dsh-tool-scope: %s', msg)
      console.error('[tool-scope] ' + msg)
    }
  }

  const installPack = (agent, state, known, pack) => {
    const names = restrictableNames(packTools(known, pack), state.restrictable)
    if (!names.length) return false
    const current = state.packDisposers.get(pack.id)
    if (current && JSON.stringify(current.names) === JSON.stringify(names)) return false
    try { current?.dispose?.() } catch { /* agent scope may already be gone */ }
    state.packDisposers.delete(pack.id)
    const dispose = agent.ctx.tools.restrict({ deny: names })
    state.packDisposers.set(pack.id, { dispose, names })
    return true
  }

  const refreshPacks = (agent, state) => {
    const current = visibleTools(agent)
    state.toolNames = [...new Set([...state.toolNames, ...current])]
    for (const name of restrictableTools(agent)) state.restrictable.add(name)
    for (const pack of packsForMode(state.mode, packs)) {
      if (state.loadedPacks.has(pack.id)) continue
      try {
        if (installPack(agent, state, state.toolNames, pack)) {
          say(`模式 ${state.mode || '(默认)'} 收起工具包 ${pack.id}（${packTools(state.toolNames, pack).length} 个）`)
        }
      } catch (error) {
        const msg = `工具包 ${pack.id} 收起失败（该包保持可见）: ${String(error?.message ?? error)}`
        ctx.logger?.warn?.('dsh-tool-scope: %s', msg)
        console.error('[tool-scope] ' + msg)
      }
    }
  }

  const bind = (agent) => {
    if (!enable || !agent?.id || !agent?.ctx) return
    if (states.has(agent.id)) {
      // agent/created may precede preset tool injection; refresh after inbox insertion.
      const state = states.get(agent.id)
      const current = visibleTools(agent)
      state.toolNames = [...new Set([...state.toolNames, ...current])]
      for (const name of restrictableTools(agent)) state.restrictable.add(name)
      refreshBase(agent, state)
      refreshScenario(agent, state)
      refreshPacks(agent, state)
      return state
    }

    const known = knownTools()
    if (!known.length) return

    const agentTools = visibleTools(agent)
    const state = { baseDispose: null, baseSignature: '', scenarioDispose: null, scenario: '', scenarioSignature: '', packDisposers: new Map(), loadedPacks: new Set(), mode: '', refreshing: false,
      lastKnownNames: new Set(), refreshPending: false, refreshFollowUps: 0,
      toolNames: agentTools, restrictable: restrictableTools(agent) }
    states.set(agent.id, state)

    refreshBase(agent, state)
    refreshScenario(agent, state)
    const mode = state.mode
    const baseDeny = restrictableNames(computeDeny(mode, state.toolNames, rules), state.restrictable)
    const packDeny = restrictableNames(deferredPackTools(mode, agentTools, packs), state.restrictable)
    refreshPacks(agent, state)
    if (!baseDeny.length && !packDeny.length) say(`模式 ${mode || '(默认)'} 无需要收窄的工具`)
    return state
  }

  if (enable && packs.length) {
    ctx.tools.register(defineTool({
      name: 'tool_pack',
      description: '按需加载工具包，action=list/load/unload。asset-discovery 用于有限目标识别；active-scan 用于明确假设的扫描。加载不扩大权限或范围。',
      parameters: {
        action: { type: 'string', enum: ['list', 'load', 'unload'], required: true, description: 'list/load/unload' },
        pack: { type: 'string', description: 'asset-discovery / active-scan' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
        render: (_args, v) => [{ type: 'text', text: v.ok
          ? (v.packs ? `工具包：${v.packs.map((p) => `${p.id}=${p.loaded ? '已加载' : '收起'}(${p.tools})`).join('；') || '无'}`
            : (v.loaded
              ? `工具包 ${v.pack}：已加载。下一步直接按工具名调用${v.tools && v.tools.length ? '：' + v.tools.slice(0, 12).join('、') + (v.tools.length > 12 ? ` 等 ${v.tools.length} 个` : '') : ''}；这些是本机工具，不是 MCP server，不要用 mcp_call。`
              : `工具包 ${v.pack}：已收起`))
          : `工具包操作失败：${v.error}` }],
      },
      execute(args, exec) {
        const agent = exec?.agent
        const state = stateOf(agent)
        if (!state) return Promise.resolve({ ok: false, error: '当前会话不可用' })
        const mode = modeOf(agent)
        const available = packsForMode(mode, packs)
        if (args.action === 'list') {
          return Promise.resolve({
            ok: true,
            packs: packs.map((pack) => {
              const names = packTools(state.toolNames, pack)
              const availableNow = available.some((p) => p.id === pack.id) && names.length > 0
              return {
                id: pack.id,
                label: pack.label,
                available: availableNow,
                loaded: availableNow && state.loadedPacks.has(pack.id),
                tools: names.length,
                hint: pack.hint,
              }
            }),
          })
        }
        const pack = findPack(args.pack, available)
        const known = state.toolNames
        if (!pack || !packTools(known, pack).length) return Promise.resolve({ ok: false, error: `当前模式无此工具包：${args.pack ?? '(empty)'}` })
        if (args.action === 'load') {
          state.loadedPacks.add(pack.id)
          // refreshPacks() hides every not-yet-loaded pack with tools.restrict.
          // Loading must release that specific restriction; otherwise the check
          // reports "loaded" while the tools stay hidden from the model.
          const entry = state.packDisposers.get(pack.id)
          if (entry) {
            try { entry.dispose() } catch { /* already released by agent teardown */ }
            state.packDisposers.delete(pack.id)
          }
          return Promise.resolve({ ok: true, pack: pack.id, loaded: true, tools: packTools(known, pack) })
        }
        if (args.action === 'unload') {
          state.loadedPacks.delete(pack.id)
          if (!state.packDisposers.has(pack.id)) {
            try { installPack(agent, state, known, pack) } catch (error) {
              return Promise.resolve({ ok: false, error: `工具包收起失败：${error?.message ?? String(error)}` })
            }
          }
          return Promise.resolve({ ok: true, pack: pack.id, loaded: false })
        }
        return Promise.resolve({ ok: false, error: `未知 action：${args.action}` })
      },
    }))
  }

  ctx.on('agent/created', (payload) => bind(payload?.agent))
  // 会话恢复/接手时也会走到这里：同 agent 幂等，不会重复挂。
  ctx.on('agent/inbox/inserted', (info) => bind(info?.agent))

  ctx.on('agent/disposed', (payload) => {
    const agent = payload?.agent ?? payload
    const id = agent?.id
    if (!id) return
    const state = states.get(id)
    if (!state) return
    states.delete(id)
    for (const entry of state.packDisposers.values()) {
      try { entry.dispose() } catch { /* agent scope 随 agent 一起销毁，这里只做尽力释放 */ }
    }
    try { state.scenarioDispose?.() } catch { /* 同上 */ }
    try { state.baseDispose?.() } catch { /* 同上 */ }
  })

  const sameNameSet = (left, right) => left.size === right.size && [...left].every(name => right.has(name))

  const refreshAgent = (agentId) => {
    const state = states.get(agentId)
    if (!state) return
    if (state.refreshing) {
      const current = new Set(knownTools())
      if (!sameNameSet(state.lastKnownNames, current)) state.refreshPending = true
      return
    }
    state.refreshing = true
    const before = new Set(knownTools())
    state.lastKnownNames = before
    state.refreshPending = false
    let agent
    let available = false
    try {
      agent = ctx.agents?.get?.(agentId) || ctx.get?.('agents')?.get?.(agentId)
      if (!agent) return
      available = true
      const current = visibleTools(agent)
      state.toolNames = [...new Set([...state.toolNames, ...current])]
      for (const name of restrictableTools(agent)) state.restrictable.add(name)
      refreshBase(agent, state)
      refreshScenario(agent, state)
      refreshPacks(agent, state)
    } catch (error) {
      const msg = `工具变化后刷新失败（保持原工具面）: agent=${agentId} ${String(error?.message ?? error)}`
      ctx.logger?.warn?.('dsh-tool-scope: %s', msg)
      console.error('[tool-scope] ' + msg)
    } finally {
      state.refreshing = false
      if (available) {
        const after = new Set(knownTools())
        const changed = state.refreshPending || !sameNameSet(before, after)
        state.refreshPending = false
        if (changed) {
          if (state.refreshFollowUps < 8) {
            state.refreshFollowUps += 1
            queueMicrotask(() => refreshAgent(agentId))
          } else {
            state.refreshFollowUps = 0
            const msg = `工具刷新未收敛，已停止继续重算: agent=${agentId}`
            ctx.logger?.warn?.('dsh-tool-scope: %s', msg)
            console.error('[tool-scope] ' + msg)
          }
        } else {
          state.refreshFollowUps = 0
        }
      }
    }
  }

  ctx.on('tools/change', () => {
    for (const agentId of states.keys()) refreshAgent(agentId)
  })

  say(
    `启用=${enable ? '是' : '否'} 规则=${rules.map((r) => `${r.id}(${r.modes.join('/')})`).join(' ') || '(无)'} 工具包=${packs.map((p) => p.id).join('/') || '(无)'}`,
  )
}

export { RULES, computeDeny, computeScenarioDeny, enabledRules, matchByRule, PACKS, deferredPackTools, enabledPacks, findPack, packTools, packsForMode }
