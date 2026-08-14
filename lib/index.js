/**
 * dsh-research-first — 开发前「调查优先」助手插件（v2）
 *
 * 定位（与 v1 的硬门禁不同）：不把"查证"做成极端的必要条件，
 * 而是"优先尝试、无感引导、受阻提醒、全程留痕"。
 *
 * 核心行为：
 *   1. 软引导（默认 intensity=remind）：未调查就想修改，不拦截，而是
 *      注入一条提醒（模型可见 + 写入会话日志），引导它先查证。
 *   2. 查证受阻检测：调查类工具（web_search 等）失败时，注入提醒——
 *      "查证受阻，存在便捷途径但遇到问题，可询问用户是否继续"。
 *   3. 调查规范注入：往 systemPrompt 加一段"黄金调查姿势"（带版本查、
 *      先找官方途径、查证受阻时说明并询问用户）。
 *   4. 踩雷检测：连续失败后，提醒先查社区反馈（GitHub issues）。
 *
 * 需要"硬拦"时，把 intensity 配成 warn（挂审批）或 block（拒绝）即可。
 *
 * 挂载的官方扩展点：
 *   - tools/pre-execute  (waterfall)：标记调查 / 决定放行、提醒、拒绝
 *   - tools/post-execute (waterfall)：注入提醒、检测查证受阻、统计失败
 *   - agent/pre-step     (waterfall)：每个新 turn 重置调查标记
 *   - systemPrompt.section：注入调查规范
 */

import { randomUUID } from 'node:crypto'

/** 稳定的 Cordis 插件名。 */
const name = 'research-first'

/** 依赖：tools 驱动 pre/post-execute；systemPrompt 用于注入调查规范。 */
const inject = ['tools', 'systemPrompt']

/** 默认"调查类"工具名。 */
const DEFAULT_INVESTIGATION_TOOLS = [
  'read',
  'grep',
  'glob',
  'web_search',
  'read_image',
  'ask_user_question',
  'skill',
]

/** 默认"修改类"工具名。 */
const DEFAULT_MUTATION_TOOLS = [
  'write',
  'edit',
  'bash',
  'pwsh',
  'str_replace_editor',
]

/** 软提醒：未调查就想修改。 */
const INVESTIGATE_HINT =
  '开发前优先调查：这个修改可能涉及版本差异、官方推荐途径或已知问题。建议先用 read 看目标文件当前内容、用 web_search 带版本号查证官方文档或社区反馈，再动手。'

/** 查证受阻的提醒（含"可询问用户是否继续"）。 */
const CHECK_BLOCKED =
  '调查工具执行失败（可能网络受限，如无法访问 GitHub）。若存在官方文档/CLI 等便捷途径但当前无法访问，请向用户说明受阻原因，并询问是否在未查证的情况下继续。'

/** 连续失败后的提醒：先查社区。 */
const CHECK_COMMUNITY =
  '最近连续失败。请先查社区反馈（web_search 搜索报错关键字 + 版本号 + GitHub issues）确认不是已知 bug，再继续。'

/** 注入 systemPrompt 的调查规范。 */
const RESEARCH_NORM = [
  '动手修改前，优先做一次低成本调查：',
  '1. 先 read 目标文件/相关 package.json 与 lock 文件，拿到确切的当前内容与依赖版本。',
  '2. 查技术问题时带上版本号与系统信息（OS、运行时版本），优先查对应版本的问题。',
  '3. 先问一句"这件事有没有官方 CLI / API / 正规途径？"，优先用官方途径而非手改文件。',
  '4. 若查证受阻（如无法访问 GitHub），向用户说明原因并询问是否继续，不要静默跳过。',
].join('\n')

/** 构造一条 plugin-sourced 的提醒消息（会进会话日志，可追溯）。
 *  手写 UserMessage 结构（等价 createUserMessage 产物），零 dsh 包 import，
 *  使插件能通过 symlink 直接加载，无需 pnpm 解析依赖。 */
function notice(summary, text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'plugin',
      plugin: 'dsh-research-first',
      form: 'notice',
      summary,
    },
  }
}

/** 每个 agent 一份的运行时状态。 */
const states = new WeakMap()

function stateOf(agent) {
  let state = states.get(agent)
  if (state === undefined) {
    state = {
      investigated: false,
      failures: 0,
      pendingReason: null,
    }
    states.set(agent, state)
  }
  return state
}

/** 每个 exec 一份的待注入提醒（pre 存、post 取，并行安全）。 */
const pendingReminders = new WeakMap()

function apply(ctx, config = {}) {
  // 默认软引导，不再默认硬拦。
  const intensity = config.intensity ?? 'remind'
  const investigationTools = new Set(
    config.investigationTools ?? DEFAULT_INVESTIGATION_TOOLS,
  )
  const mutationTools = new Set(config.mutationTools ?? DEFAULT_MUTATION_TOOLS)
  const failureThreshold =
    Number.isInteger(config.failureThreshold) && config.failureThreshold >= 1
      ? config.failureThreshold
      : 2
  const injectNorm = config.injectNorm ?? true
  const detectBlocked = config.detectBlocked ?? true

  // —— 注入调查规范（软引导，养成"带版本查 / 先找官方途径"的习惯）。
  if (injectNorm) {
    ctx.systemPrompt.section({
      name: 'research-first',
      order: 106,
      text: RESEARCH_NORM,
    })
  }

  // —— 每个新 turn 的第一个 step，重置"已调查"标记。
  ctx.on('agent/pre-step', async ({ agent, step }, next) => {
    if (agent !== undefined && step === 1) {
      stateOf(agent).investigated = false
    }
    return next()
  })

  // —— 工具执行前：标记调查 / 决定放行、提醒或拒绝。
  ctx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec.agent
    if (agent === undefined) return next()

    const state = stateOf(agent)

    // 调查类工具：标记已调查，放行。
    if (investigationTools.has(exec.name)) {
      state.investigated = true
      return next()
    }

    // 非修改类工具：放行。
    if (!mutationTools.has(exec.name)) return next()

    // 已调查：放行。
    if (state.investigated) return next()

    // 未调查就修改。
    const reason = state.pendingReason ?? INVESTIGATE_HINT
    state.pendingReason = null

    if (intensity === 'block') {
      return { kind: 'deny', reason }
    }
    if (intensity === 'warn') {
      return { kind: 'ask', reason }
    }
    // remind（默认）：放行，但挂一条提醒，待 post-execute 注入。
    pendingReminders.set(exec, notice('research-before-edit', reason))
    return next()
  })

  // —— 工具执行后：注入提醒、检测查证受阻、统计失败。
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const agent = exec.agent
    if (agent === undefined) return next()

    const state = stateOf(agent)
    const contexts = []

    // 1) 注入 pre-execute 挂起的软提醒。
    const reminder = pendingReminders.get(exec)
    if (reminder !== undefined) {
      pendingReminders.delete(exec)
      contexts.push(reminder)
    }

    // 2) 查证受阻：调查类工具失败。
    if (detectBlocked && investigationTools.has(exec.name) && result.isError) {
      contexts.push(notice('research-blocked', CHECK_BLOCKED))
    }

    // 3) 踩雷统计。
    if (result.isError) {
      state.failures += 1
      if (state.failures >= failureThreshold) {
        state.failures = 0
        state.investigated = false
        state.pendingReason = CHECK_COMMUNITY
      }
    } else {
      state.failures = 0
    }

    if (contexts.length > 0) {
      return { kind: 'accept', additionalContexts: contexts }
    }
    return next()
  })
}

export { name, inject, apply }
