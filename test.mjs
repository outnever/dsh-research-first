/**
 * dsh-research-first v2 的 mock 单元测试。
 * 不 boot dsh，mock ctx + 事件，验证软引导 / 受阻提醒 / 踩雷 / 硬拦档位。
 */
import { apply } from './lib/index.js'

let pass = 0
let fail = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) {
    pass += 1
    console.log(`  ✓ ${label}`)
  } else {
    fail += 1
    console.log(`  ✗ ${label}\n    期望 ${JSON.stringify(expected)}\n    实际 ${JSON.stringify(actual)}`)
  }
}

function makeCtx() {
  const listeners = {}
  const sections = []
  const ctx = {
    on(name, fn) {
      ;(listeners[name] ??= []).push(fn)
      return fn
    },
    systemPrompt: { section: (s) => { sections.push(s) } },
    logger: { warn: () => {}, info: () => {} },
  }
  return { ctx, listeners, sections }
}

const ALLOW = async () => ({ kind: 'allow' })
const ACCEPT = async () => ({ kind: 'accept' })

const pre = (l, exec) => l['tools/pre-execute'][0](exec, ALLOW)
const post = (l, exec, result) => l['tools/post-execute'][0](exec, result, ACCEPT)

console.log('场景1（默认 remind）：未调查就 write → 放行，但注入提醒')
{
  const { ctx, listeners } = makeCtx()
  apply(ctx, {})   // 默认 remind
  const exec = { name: 'write', agent: {} }
  const d1 = await pre(listeners, exec)
  check('pre-execute 放行', d1.kind, 'allow')
  const d2 = await post(listeners, exec, { isError: false })
  check('post-execute 返回 accept', d2.kind, 'accept')
  const ctxs = d2.additionalContexts ?? []
  check('注入了 1 条提醒', ctxs.length, 1)
  check('提醒 role=user', ctxs[0]?.role, 'user')
  check('提醒 source.kind=plugin', ctxs[0]?.source?.kind, 'plugin')
  check('提醒 source.plugin=本插件', ctxs[0]?.source?.plugin, 'dsh-research-first')
  check('提醒含"优先调查"', /调查/.test(ctxs[0]?.content?.[0]?.text ?? ''), true)
}

console.log('场景2：先 read 调查再 write → 放行且无提醒')
{
  const { ctx, listeners } = makeCtx()
  apply(ctx, {})
  const agent = {}
  await pre(listeners, { name: 'read', agent })
  const exec = { name: 'write', agent }
  const d1 = await pre(listeners, exec)
  const d2 = await post(listeners, exec, { isError: false })
  check('write 放行', d1.kind, 'allow')
  check('无 additionalContexts', d2.additionalContexts, undefined)
}

console.log('场景3：查证受阻（web_search 失败）→ 注入受阻提醒')
{
  const { ctx, listeners } = makeCtx()
  apply(ctx, {})
  const exec = { name: 'web_search', agent: {} }
  const d = await post(listeners, exec, { isError: true })
  const ctxs = d.additionalContexts ?? []
  check('注入了 1 条提醒', ctxs.length, 1)
  check('提醒含"受阻/无法访问"', /受阻|无法访问/.test(ctxs[0]?.content?.[0]?.text ?? ''), true)
}

console.log('场景4：连续失败 2 次 → 下次未调查修改被提醒"查社区"')
{
  const { ctx, listeners } = makeCtx()
  apply(ctx, { failureThreshold: 2 })
  const agent = {}
  await pre(listeners, { name: 'read', agent })   // 先调查
  await post(listeners, { name: 'bash', agent }, { isError: true }) // 失败1
  await post(listeners, { name: 'bash', agent }, { isError: true }) // 失败2 → 重置调查 + 查社区
  const exec = { name: 'write', agent }
  await pre(listeners, exec)   // remind 档放行 + 挂提醒
  const d = await post(listeners, exec, { isError: false })
  const ctxs = d.additionalContexts ?? []
  check('提醒含"社区"', /社区|GitHub/.test(ctxs[0]?.content?.[0]?.text ?? ''), true)
}

console.log('场景5：intensity=block → 未调查 write 被 deny')
{
  const { ctx, listeners } = makeCtx()
  apply(ctx, { intensity: 'block' })
  const d = await pre(listeners, { name: 'write', agent: {} })
  check('kind === deny', d.kind, 'deny')
}

console.log('场景6：intensity=warn → 未调查 edit 被 ask')
{
  const { ctx, listeners } = makeCtx()
  apply(ctx, { intensity: 'warn' })
  const d = await pre(listeners, { name: 'edit', agent: {} })
  check('kind === ask', d.kind, 'ask')
}

console.log('场景7：调查规范注入 systemPrompt')
{
  const { ctx, sections } = makeCtx()
  apply(ctx, {})
  check('注册了 section', sections.length >= 1, true)
  check('section name=research-first', sections[0]?.name, 'research-first')
  check('规范含"版本"', /版本/.test(sections[0]?.text ?? ''), true)
  check('规范含"官方"', /官方/.test(sections[0]?.text ?? ''), true)
}

console.log('场景8：agent/pre-step step=1 重置调查标记')
{
  const { ctx, listeners } = makeCtx()
  apply(ctx, {})
  const agent = {}
  await pre(listeners, { name: 'read', agent })   // 调查
  await listeners['agent/pre-step'][0]({ agent, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const exec = { name: 'write', agent }
  const d1 = await pre(listeners, exec)
  await post(listeners, exec, { isError: false })
  check('重置后 write 仍放行（软引导）', d1.kind, 'allow')
}

console.log(`\n结果：${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
