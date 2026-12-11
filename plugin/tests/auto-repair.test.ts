import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RepairWorkflow } from '../src/repair.ts'
import { AutoRepair, AUTO_REPAIR_CONFIG_KEY, type AutoRepairDependencies, type PreviewLaunchState } from '../src/auto-repair.ts'
import { OrcaCli } from '../src/adapters/orca-cli.ts'
import { AutoRepairAccessError } from '../src/domain/auto-repair.ts'
import { AppError, type Option, type Task, type TaskPage } from '../src/domain/model.ts'

const task = (id: string, number: number, project: Option, status = '待处理'): Task => ({
  id,
  number,
  name: `Bug ${number}`,
  project,
  issueType: { id: 'bug', name: '缺陷' },
  status: { id: status, name: status }
})

function harness(pages: TaskPage[], options: {
  projects?: Option[]
  sessions?: { state: 'working' | 'blocked' | 'waiting' | 'done' }[]
  dispatch?: AutoRepairDependencies['dispatch']
  launch?: (scope: string, taskId: string) => Promise<PreviewLaunchState>
  truncated?: boolean
  listError?: AppError
  storageError?: boolean
  scope?: string
  beforePage?: (after: string) => Promise<void>
  installedAgents?: AutoRepairDependencies['installedAgents']
} = {}) {
  const store = new Map<string, unknown>()
  let clock = 1_000_000
  let listCalls = 0
  const projects = options.projects ?? [{ id: 'local', name: 'SidusLinkPro' }]
  const deps = {
    dispatch: (input: Parameters<AutoRepairDependencies['dispatch']>[0]) => {
      assert.ok(options.dispatch, 'preview cannot dispatch')
      return options.dispatch(input)
    },
    listContext: async () => {
      listCalls++
      if (options.listError) throw options.listError
      return {
        scope: options.scope ?? 'scope',
        check: () => {},
        readPage: async (after: string) => {
          await options.beforePage?.(after)
          const index = after === '' ? 0 : Number(after)
          const page = pages[Math.min(index, pages.length - 1)]!
          return { ...page, nextCursor: index + 1 < pages.length ? String(index + 1) : null }
        }
      }
    },
    scopeContext: async (_team: string, signal?: AbortSignal) => {
      const scope = options.scope ?? 'scope'
      return { scope, check: () => {
        signal?.throwIfAborted()
        if (scope !== (options.scope ?? 'scope')) throw new AppError('stale', '账号已变化')
      } }
    },
    launchState: async (scope: string, taskId: string) => options.launch?.(scope, taskId) ?? 'none' as const,
    projects: async () => projects,
    installedAgents: async () => options.installedAgents?.() ?? { agents: [{ id: 'codex', name: 'Codex', preferred: true }] },
    sessions: async () => ({ sessions: options.sessions ?? [], truncated: options.truncated === true }),
    store: {
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: unknown) => {
        if (options.storageError) throw new Error('fixture: storage write failed')
        store.set(key, value)
      }
    },
    now: () => clock
  }
  return {
    scheduler: new AutoRepair(deps),
    restore: () => new AutoRepair(deps),
    store,
    advance: (ms: number) => { clock += ms },
    listCalls: () => listCalls
  }
}

const enable = (scheduler: AutoRepair, overrides: Partial<Parameters<AutoRepair['configure']>[0]> = {}, signal?: AbortSignal) =>
  scheduler.configure({
    team: 'team',
    projectId: 'all',
    projectName: '',
    concurrency: 3,
    intervalSeconds: 60,
    agentId: null,
    enabled: true,
    ...overrides
  }, signal)

function latch() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

test('auto repair: pinned Agent round-trips, stays scoped, and can be reset while paused', async () => {
  const options = {
    scope: 'account-one',
    installedAgents: async () => ({ agents: [{ id: 'codex', name: 'Codex', preferred: false }] })
  }
  const { scheduler, restore, listCalls } = harness([{ items: [], nextCursor: null }], options)
  try {
    assert.equal((await enable(scheduler, { agentId: 'codex' })).config?.agentId, 'codex')
    assert.equal((await scheduler.pause('手动暂停', 'team')).config?.agentId, 'codex')
    assert.equal((await scheduler.status('another-team')).config, null)
    scheduler.stop()
    const restarted = restore()
    try {
      assert.equal((await restarted.status('team')).config?.agentId, 'codex')
      assert.equal((await restarted.resume('team')).config?.agentId, 'codex')
      await restarted.pause('手动暂停', 'team')
      const before = listCalls()
      const saved = await enable(restarted, { enabled: false, agentId: null })
      assert.equal(saved.config?.agentId, null)
      assert.equal(saved.config?.enabled, false)
      assert.equal(saved.config?.pausedReason, '手动暂停')
      assert.equal(listCalls(), before)
      options.scope = 'account-two'
      assert.equal((await restarted.status('team')).config, null)
    } finally { restarted.stop() }
  } finally { scheduler.stop() }
})

test('auto repair: missing or unreadable Agent never replaces preference or blocks collecting Bugs', async () => {
  let inventoryReads = 0
  const options = {
    installedAgents: async () => {
      inventoryReads++
      return { agents: [{ id: 'codex', name: 'Codex', preferred: false }] }
    }
  }
  const source = { id: 'ones', name: 'Sidus Link Pro' }
  const { scheduler, store } = harness([{ items: [task('a', 1, source)], nextCursor: null }], options)
  try {
    await enable(scheduler, { agentId: 'codex' })
    options.installedAgents = async () => ({ agents: [] })
    const previous = store.get(AUTO_REPAIR_CONFIG_KEY)
    await assert.rejects(enable(scheduler, { agentId: 'other' }), /已不可用/)
    assert.equal(store.get(AUTO_REPAIR_CONFIG_KEY), previous)
    options.installedAgents = async () => { throw new AppError('cli', 'fixture error') }
    await assert.rejects(enable(scheduler, { agentId: 'other' }), /未保存/)
    assert.equal(store.get(AUTO_REPAIR_CONFIG_KEY), previous)
    assert.equal((await scheduler.tick('team')).queued, 1)
    const saved = await enable(scheduler, { agentId: 'codex', concurrency: 1 })
    assert.equal(saved.config?.agentId, 'codex')
    assert.equal(saved.config?.concurrency, 1)
    assert.equal(saved.queued, 1)
    assert.equal(inventoryReads, 1)
    assert.equal((await enable(scheduler)).config?.agentId, null)
  } finally { scheduler.stop() }
})

test('auto repair: late Agent inventory cannot save a choice after account change or cancellation', async () => {
  for (const cancel of [false, true]) {
    const reached = latch(), release = latch()
    const controller = new AbortController()
    const options = {
      scope: 'account-one',
      installedAgents: async () => {
        reached.resolve()
        await release.promise
        return { agents: [{ id: 'codex', name: 'Codex', preferred: false }] }
      }
    }
    const { scheduler, store } = harness([{ items: [], nextCursor: null }], options)
    try {
      const saving = enable(scheduler, { agentId: 'codex' }, controller.signal)
      await reached.promise
      if (cancel) controller.abort()
      else options.scope = 'account-two'
      release.resolve()
      await assert.rejects(saving, cancel ? /abort/i : /账号已变化/)
      assert.equal(store.has(AUTO_REPAIR_CONFIG_KEY), false)
    } finally { release.resolve(); scheduler.stop() }
  }
})

test('auto repair: installed Agent inventory is local and strict, without manual repair fallback', async () => {
  const cli = new OrcaCli(async (args, cwd) => {
    assert.deepEqual(args, ['agent', 'installed'])
    assert.equal(cwd, undefined)
    return { agents: [{ id: 'codex', name: 'Codex', default: true }] }
  })
  assert.deepEqual((await cli.installedAgents()).agents, [{ id: 'codex', name: 'Codex', preferred: true }])
  await assert.rejects(new OrcaCli(async () => { throw new AppError('cli', 'fixture missing command') }).installedAgents(), /missing command/)
})

test('auto repair: queues only the selected project and default statuses', async () => {
  const source = { id: 'ones', name: 'Sidus Link Pro' }
  const other = { id: 'other', name: 'Other' }
  const { scheduler } = harness([{
    items: [
      task('a', 2, source),
      task('b', 1, source, '重新打开'),
      task('c', 3, source, '修复中'),
      task('d', 4, other)
    ],
    nextCursor: null
  }])
  try {
    const status = await enable(scheduler, { projectId: 'ones', projectName: 'Sidus Link Pro' })
    assert.deepEqual(status.items.map(item => [item.number, item.state]), [[1, 'queued'], [2, 'queued']])
    assert.equal(status.queued, 2)
    assert.equal(status.skipped, 0)
    assert.equal(status.lastScanAt, 1_000_000)
    assert.equal(status.lastFullScanAt, 1_000_000)
  } finally { scheduler.stop() }
})

test('auto repair: existing records and unmapped projects are skipped with reasons', async () => {
  const source = { id: 'ones', name: 'Sidus Link Pro' }
  const unmapped = { id: 'other', name: 'No Local Project' }
  const { scheduler } = harness([{
    items: [task('a', 1, source), task('b', 2, unmapped)],
    nextCursor: null
  }], { launch: async (_scope, id) => id === 'a' ? 'recorded' : 'none' })
  try {
    const status = await enable(scheduler)
    assert.deepEqual(status.items.map(item => [item.taskId, item.state, item.reason]), [
      ['a', 'skipped', '已有执行记录'],
      ['b', 'skipped', '项目未映射']
    ])
    assert.equal(status.queued, 0)
    assert.equal(status.skipped, 2)
  } finally { scheduler.stop() }
})

test('auto repair: counts only working sessions and respects concurrency', async () => {
  const source = { id: 'ones', name: 'Sidus Link Pro' }
  const { scheduler } = harness([{ items: [task('a', 1, source)], nextCursor: null }], {
    sessions: [{ state: 'working' }, { state: 'working' }, { state: 'blocked' }]
  })
  try {
    const status = await enable(scheduler, { concurrency: 2 })
    assert.equal(status.working, 2)
    assert.equal(status.blocked, 1)
    assert.equal(status.atCapacity, true)
    assert.equal(status.sessionsKnown, true)
  } finally { scheduler.stop() }
})

test('auto repair: pausing stops scanning and resuming scans again', async () => {
  const source = { id: 'ones', name: 'Sidus Link Pro' }
  const harnessed = harness([{ items: [task('a', 1, source)], nextCursor: null }])
  const { scheduler } = harnessed
  try {
    await enable(scheduler)
    const afterEnable = harnessed.listCalls()
    const paused = await scheduler.pause(undefined, 'team')
    assert.equal(paused.config?.enabled, false)
    assert.equal(paused.config?.pausedReason, '已暂停')
    await scheduler.tick('team')
    assert.equal(harnessed.listCalls(), afterEnable)
    const resumed = await scheduler.resume('team')
    assert.equal(resumed.config?.enabled, true)
    assert.equal(harnessed.listCalls(), afterEnable + 1)
  } finally { scheduler.stop() }
})

test('auto repair: confirmed ONES identity mismatch revokes the whole queue', async () => {
  const { scheduler } = harness([{ items: [], nextCursor: null }], { listError: new AutoRepairAccessError('identity', 'identity') })
  try {
    const status = await enable(scheduler)
    assert.equal(status.config, null)
    assert.equal(status.reapprovalRequired, true)
    assert.match(status.lastError, /账号已变化/)
  } finally { scheduler.stop() }
})

test('auto repair: truncated sessions are reported and do not dispatch anything', async () => {
  const source = { id: 'ones', name: 'Sidus Link Pro' }
  const { scheduler, store } = harness([{ items: [task('a', 1, source)], nextCursor: null }], { truncated: true })
  try {
    const status = await enable(scheduler)
    assert.equal(status.sessionsKnown, false)
    assert.equal(status.cliAvailable, false)
    assert.equal(status.queued, 1)
    assert.match(status.lastError, /会话/)
    assert.deepEqual([...store.keys()], [AUTO_REPAIR_CONFIG_KEY])
  } finally { scheduler.stop() }
})

test('auto repair: full reconciliation drops tasks that left the list', async () => {
  const source = { id: 'ones', name: 'Sidus Link Pro' }
  const pages: TaskPage[] = [{ items: [task('a', 1, source), task('b', 2, source)], nextCursor: null }]
  const { scheduler, advance } = harness(pages)
  try {
    await enable(scheduler)
    pages[0] = { items: [task('b', 2, source)], nextCursor: null }
    advance(11 * 60 * 1000)
    const status = await scheduler.tick('team')
    assert.deepEqual(status.items.map(item => item.taskId), ['b'])
  } finally { scheduler.stop() }
})

test('auto repair: increment adds new bugs, removes visibly ineligible bugs and keeps unseen pages', async () => {
  const source = { id: 'ones', name: 'Sidus Link Pro' }
  const pages: TaskPage[] = [
    { items: [task('a', 1, source)], nextCursor: '1' },
    { items: [task('b', 2, source)], nextCursor: null }
  ]
  const { scheduler, advance } = harness(pages)
  try {
    assert.deepEqual((await enable(scheduler)).items.map(item => item.taskId), ['a', 'b'])
    pages[0] = { items: [task('a', 1, source, '修复中'), task('c', 3, source)], nextCursor: '1' }
    advance(60_000)
    const status = await scheduler.tick('team')
    assert.deepEqual(status.items.map(item => item.taskId), ['b', 'c'])
    assert.equal(status.lastFullScanAt, 1_000_000)
  } finally { scheduler.stop() }
})

test('auto repair: changing project discards the in-flight queue from the previous project', async () => {
  const source = { id: 'ones', name: 'Sidus Link Pro' }
  const other = { id: 'other', name: 'Other' }
  const reached = latch()
  const release = latch()
  const { scheduler, store } = harness([{ items: [task('a', 1, source), task('b', 2, other)], nextCursor: null }], {
    beforePage: async () => {
      reached.resolve()
      await release.promise
    }
  })
  try {
    const first = enable(scheduler, { projectId: source.id, projectName: source.name })
    await reached.promise
    const second = enable(scheduler, { projectId: other.id, projectName: other.name })
    await new Promise(resolve => setImmediate(resolve))
    release.resolve()
    await first
    assert.deepEqual((await second).items.map(item => item.taskId), ['b'])
    assert.deepEqual([...store.keys()], [AUTO_REPAIR_CONFIG_KEY])
  } finally { release.resolve(); scheduler.stop() }
})

test('auto repair: status does not show another team or account queue', async () => {
  const source = { id: 'ones', name: 'Sidus Link Pro' }
  const options = { scope: 'account-one' }
  const { scheduler, listCalls, restore } = harness([{ items: [task('a', 1, source)], nextCursor: null }], options)
  try {
    assert.equal((await enable(scheduler)).queued, 1)
    const otherTeam = await scheduler.status('another-team')
    assert.equal(otherTeam.teamMismatch, true)
    assert.deepEqual(otherTeam.items, [])
    options.scope = 'account-two'
    const before = listCalls()
    const otherAccount = await scheduler.tick('team')
    assert.deepEqual(otherAccount.items, [])
    assert.equal(otherAccount.lastScanAt, null)
    assert.equal(otherAccount.reapprovalRequired, true)
    assert.equal(listCalls(), before)
    await assert.rejects(scheduler.resume('team'), /重新启用/)
    const restarted = restore()
    try {
      await restarted.start()
      assert.equal((await restarted.status('team')).reapprovalRequired, true)
      assert.equal(listCalls(), before)
      assert.equal((await enable(restarted)).queued, 1)
    } finally { restarted.stop() }
  } finally { scheduler.stop() }
})

test('auto repair: Orca adapter uses the local agent inventory and rejects partial or duplicate results', async () => {
  const agent = { orcaSessionId: 'orca_session_id:fixture', state: 'working', hostId: 'local' }
  const complete = new OrcaCli(async args => {
    assert.deepEqual(args, ['agent', 'list', '--environment', 'local'])
    return { agents: [agent], truncated: false }
  })
  assert.deepEqual((await complete.sessions()).sessions.map(session => session.state), ['working'])
  const partial = new OrcaCli(async () => ({ agents: [agent], truncated: true }))
  await assert.rejects(partial.sessions(), /不完整/)
  const duplicate = new OrcaCli(async () => ({ agents: [agent, agent], truncated: false }))
  await assert.rejects(duplicate.sessions(), /重复标识/)
})

test('auto repair: restart ignores legacy snapshots and rebuilds the saved project from scratch', async () => {
  const a = { id: 'alpha', name: 'Alpha' }
  const b = { id: 'beta', name: 'Beta' }
  const options = { projects: [a, b], storageError: false }
  const { scheduler, store, restore } = harness([{ items: [task('a', 1, a), task('b', 2, b)], nextCursor: null }], options)
  try {
    const first = await enable(scheduler, { projectId: a.id, projectName: a.name })
    store.set('auto-repair.queue.v1', { team: 'team', scope: 'scope', items: first.items, lastFullScanAt: first.lastFullScanAt })
    options.storageError = true
    await assert.rejects(enable(scheduler, { projectId: b.id, projectName: b.name }), /storage/)
    assert.deepEqual((await scheduler.status('team')).items.map(item => item.taskId), ['a'])
    options.storageError = false
    await enable(scheduler, { projectId: b.id, projectName: b.name })
  } finally { scheduler.stop() }
  const restarted = restore()
  try {
    const before = await restarted.status('team')
    assert.equal(before.config?.projectId, 'beta')
    assert.equal(before.coverage, 'unchecked')
    assert.deepEqual(before.items, [])
    await restarted.start()
    const after = await restarted.status('team')
    assert.equal(after.coverage, 'reconciled')
    assert.deepEqual(after.items.map(item => item.taskId), ['b'])
  } finally { restarted.stop() }
})

test('auto repair: a temporary failure keeps a stale snapshot; permission revocation clears it', async () => {
  const source = { id: 'ones', name: 'Sidus Link Pro' }
  const options: { listError?: AppError } = {}
  const { scheduler } = harness([{ items: [task('a', 1, source)], nextCursor: null }], options)
  try {
    await enable(scheduler)
    options.listError = new AppError('network', 'fixture: timeout')
    const transient = await scheduler.tick('team')
    assert.equal(transient.coverage, 'stale')
    assert.equal(transient.queued, 1)
    options.listError = new AutoRepairAccessError('team-list', 'forbidden')
    const denied = await scheduler.tick('team')
    assert.equal(denied.reapprovalRequired, true)
    assert.deepEqual(denied.items, [])
    assert.equal(denied.lastScanAt, null)
    await assert.rejects(scheduler.resume('team'), /重新启用/)
  } finally { scheduler.stop() }
})

test('auto repair: after logout an old in-flight response cannot republish the queue', async () => {
  const source = { id: 'ones', name: 'Sidus Link Pro' }
  const reached = latch()
  const release = latch()
  const { scheduler } = harness([{ items: [task('a', 1, source)], nextCursor: null }], {
    beforePage: async () => { reached.resolve(); await release.promise }
  })
  try {
    const scan = enable(scheduler)
    await reached.promise
    await scheduler.revokeAccess('fixture: logout')
    release.resolve()
    await scan
    const status = await scheduler.status('team')
    assert.equal(status.reapprovalRequired, true)
    assert.deepEqual(status.items, [])
    await assert.rejects(scheduler.resume('team'), /重新启用/)
  } finally { release.resolve(); scheduler.stop() }
})

test('auto repair: incomplete full scan still ingests increments and counts beyond the display limit', async () => {
  const source = { id: 'ones', name: 'Sidus Link Pro' }
  const pages = Array.from({ length: 101 }, (_, index) => ({
    items: [task('old-' + index, index + 10, source)], nextCursor: null
  }))
  pages[0]!.items.push(task('extra', 150, source))
  const { scheduler } = harness(pages)
  try {
    const first = await enable(scheduler)
    assert.equal(first.coverage, 'incomplete')
    assert.equal(first.matched, 101)
    assert.equal(first.items.length, 100)
    assert.equal(first.lastFullScanAt, null)
    pages[0]!.items.push(task('new', 1, source))
    const next = await scheduler.tick('team')
    assert.equal(next.coverage, 'incomplete')
    assert.equal(next.matched, 102)
    assert.equal(next.items[0]?.taskId, 'new')
  } finally { scheduler.stop() }
})

test('auto repair: real journal is scoped and read without changing the journal or opening a receipt cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ones-auto-ledger-'))
  const root = join(dir, 'journal')
  const service = {
    repairContext: async () => { throw new Error('detail not needed') },
    collectRepair: async () => { throw new Error('launch not allowed') }
  }
  const workflow = new RepairWorkflow(service, { get: async () => null, set: async () => {}, delete: async () => {} }, undefined, root)
  try {
    await mkdir(root, { mode: 0o700 })
    const write = async (taskId: string, state: string, phase: string) => {
      const name = createHash('sha256').update(JSON.stringify(['scope', taskId])).digest('hex') + '.json'
      const path = join(root, name)
      const bytes = JSON.stringify({ state, phase, projectId: 'local', projectName: 'Fixture', createdAt: 1 })
      await writeFile(path, bytes, { mode: 0o600 })
      return { path, bytes }
    }
    const recorded = await write('a', 'sent', 'settled')
    await write('b', 'unknown', 'launching')
    await write('c', 'unknown', 'failed')
    const source = { id: 'ones', name: 'Sidus Link Pro' }
    const { scheduler } = harness([{ items: ['a', 'b', 'c', 'd'].map((id, i) => task(id, i + 1, source)), nextCursor: null }], {
      launch: (scope, id) => workflow.previewLaunchState(scope, id)
    })
    try {
      const status = await enable(scheduler)
      assert.deepEqual(status.items.map(item => [item.taskId, item.reason]), [
        ['d', ''], ['a', '已有执行记录'], ['b', '启动结果待核对'], ['c', '上次执行失败，请手动确认重试']
      ])
      assert.equal(await workflow.previewLaunchState('other-scope', 'a'), 'none')
      assert.deepEqual(await readdir(dir), ['journal'])
      assert.equal(await readFile(recorded.path, 'utf8'), recorded.bytes)
    } finally { scheduler.stop() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

async function settled(scheduler: AutoRepair) {
  for (let n = 0; n < 100; n++) {
    await new Promise(resolve => setImmediate(resolve))
    const status = await scheduler.status('team')
    if (!status.running) return status
  }
  assert.fail('dispatch did not settle')
}

test('execute requires explicit mode; fills fresh working slots and does not relaunch after restart', async () => {
  const source = { id: 'p', name: 'Sidus Link Pro' }
  const seen: string[] = []
  const sessions: { orcaSessionId: string; state: 'working' }[] = []
  const { scheduler, restore } = harness([{ items: ['a','b','c'].map((id,i) => task(id,i,source)), nextCursor: null }], {
    sessions,
    launch: async (_, id) => seen.includes(id) ? 'recorded' : 'none',
    dispatch: async input => {
      await input.beforeStart()
      await input.beforeLaunch()
      seen.push(input.task.id)
      sessions.push({ orcaSessionId: 'orca_session_id:' + input.task.id, state: 'working' })
      return { state: 'sent', sessionId: input.task.id }
    }
  })
  try {
    await enable(scheduler)
    assert.deepEqual(seen, [])
    await enable(scheduler, { mode:'execute', concurrency:2 })
    const result = await settled(scheduler)
    assert.deepEqual(seen, ['a','b'])
    assert.deepEqual(result.items.map(x => x.state), ['dispatched','dispatched','queued'])
  } finally { scheduler.stop() }
  const next = restore()
  try {
    await next.start()
    assert.deepEqual(seen, ['a','b'])
    sessions.shift()
    await next.tick('team')
    assert.deepEqual(seen, ['a','b','c'])
  } finally { next.stop() }
})

test('execute: unknown receipt blocks subsequent Bug across restart, until explicit reconciliation while paused', async () => {
  const seen: string[] = []
  const source = { id: 'p', name: 'Sidus Link Pro' }
  const {scheduler,restore} = harness([{items:['a','b'].map((id,i)=>task(id,i,source)),nextCursor:null}],{
    launch: async (_,id) => seen.includes(id) ? 'unknown' : 'none',
    dispatch: async input => {
      await input.beforeStart(); await input.beforeLaunch()
      seen.push(input.task.id)
      return {state:'unknown'}
    }
  })
  try {
    await enable(scheduler,{mode:'execute'})
    const status = await settled(scheduler)
    assert.ok(status.capacityHold)
    await assert.rejects(scheduler.acknowledgeCapacity('team',status.capacityHold))
  } finally {scheduler.stop()}
  const next = restore()
  try {
    await next.start()
    assert.deepEqual(seen,['a'])
    const paused = await next.pause('核对中','team')
    await assert.rejects(next.acknowledgeCapacity('team','wrong'))
    await next.acknowledgeCapacity('team',paused.capacityHold!)
    await next.resume('team')
    await settled(next)
    assert.deepEqual(seen,['a','b'])
  } finally {next.stop()}
})

test('execute: truncated inventory, capacity change or pause during preflight prevents all business writes',async()=>{
  const source = {id:'p', name:'Sidus Link Pro'}
  for (const scenario of ['truncated','full','pause']) {
    let preflights=0, writes=0
    const entered=latch(), release=latch()
    const sessions:{state:'working'}[]=[]
    const {scheduler}=harness([{items:[task('a',1,source)],nextCursor:null}],{
      sessions,truncated:scenario==='truncated',
      dispatch:async input=>{
        preflights++
        entered.resolve(); await release.promise
        await input.beforeStart(); writes++
        await input.beforeLaunch()
        return {state:'sent',sessionId:'a'}
      }
    })
    try {
      await enable(scheduler,{mode:'execute',concurrency:1})
      if(scenario!=='truncated') {
        await entered.promise
        if(scenario==='full') sessions.push({state:'working'})
        else await scheduler.pause()
        release.resolve()
      }
      await settled(scheduler)
      assert.equal(writes,0)
      assert.equal(preflights,scenario==='truncated'?0:1)
    } finally {release.resolve(); scheduler.stop()}
  }
})

test('execute: a Bug needing manual fields does not starve later eligible Bugs', async () => {
  const source = { id: 'p', name: 'Sidus Link Pro' }
  const inspected: string[] = []
  const { scheduler } = harness([{ items: ['a','b','c'].map((id,i) => task(id,i,source)), nextCursor: null }], {
    dispatch: async input => {
      inspected.push(input.task.id)
      if (input.task.id !== 'c') throw new AppError('input', '缺少必填字段。')
      await input.beforeStart()
      await input.beforeLaunch()
      return { state: 'terminal' }
    }
  })
  try {
    await enable(scheduler, { mode: 'execute', concurrency: 1 })
    const first = await settled(scheduler)
    assert.equal(first.skipped, 2)
    const next = await scheduler.tick('team')
    assert.deepEqual(inspected, ['a', 'b', 'c'])
    assert.equal(next.items.find(x => x.taskId === 'c')?.reason, '已启动终端，需核对会话')
    assert.ok(next.capacityHold)
  } finally { scheduler.stop() }
})

test('execute: cannot upgrade preview when no default Agent or explicit Agent is unavailable', async () => {
  const { scheduler, store } = harness([{ items: [], nextCursor: null }], { installedAgents: async () => ({agents:[]}) })
  try {
    await enable(scheduler)
    const preview = store.get(AUTO_REPAIR_CONFIG_KEY)
    for (const agentId of [null, 'removed']) {
      await assert.rejects(enable(scheduler, { mode:'execute', agentId }), /不可用/)
      assert.deepEqual(store.get(AUTO_REPAIR_CONFIG_KEY), preview)
    }
  } finally { scheduler.stop() }
})

test('execute: pause fences a pending dispatch even when saving the pause fails', async () => {
  const reached = latch(), release = latch()
  let writes = 0
  const options = {
    storageError: false,
    dispatch: async (input: Parameters<AutoRepairDependencies['dispatch']>[0]) => {
      reached.resolve()
      await release.promise
      await input.beforeStart()
      writes++
      await input.beforeLaunch()
      return { state: 'sent' as const, sessionId: 's' }
    }
  }
  const { scheduler } = harness([{ items: [task('a',1,{ id:'p', name:'Sidus Link Pro' })], nextCursor:null }],options)
  try {
    await enable(scheduler,{mode:'execute'})
    await reached.promise
    options.storageError = true
    await assert.rejects(scheduler.pause(), /本次会话已暂停/)
    release.resolve()
    assert.equal((await settled(scheduler)).config?.enabled,false)
    assert.equal(writes,0)
  } finally { release.resolve(); scheduler.stop() }
})
