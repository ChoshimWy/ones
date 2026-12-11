import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { dispatchAutoRepair } from '../src/auto-dispatch.ts'
import type { AutoDispatchInput } from '../src/auto-repair.ts'
import { OrcaCli } from '../src/adapters/orca-cli.ts'
import { configureInput } from '../src/domain/auto-repair.ts'
import { AppError } from '../src/domain/model.ts'
import { RepairActions } from '../src/repair-actions.ts'
import { RepairWorkflow } from '../src/repair.ts'
import { Workbench } from '../src/service.ts'
import { StatusJournal, StatusWorkflow } from '../src/status-update.ts'

/// 使用真实 Worker 业务链和私有账本，只替换 ONES 网络与 Orca CLI。
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ones-auto-dispatch-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stored = new Map<string, unknown>([['session.ones', JSON.stringify({
    userId: 'owner', token: 'fixture', label: '测试账号', teams: [{ id: 'team', name: '团队' }], expiresAt: Date.now() + 600000
  })]])
  const store = { get: async (key: string) => stored.get(key) ?? null, set: async (key: string, value: unknown) => { stored.set(key, value) },
    delete: async (key: string) => { stored.delete(key) } }
  const statuses = { pending: '待处理', confirmed: '确认', repairing: '修复中' }
  const edges = [{ uuid: 'confirm', source: 'pending', target: 'confirmed' }, { uuid: 'repair', source: 'confirmed', target: 'repairing' }]
  const state = {
    stage: 'pending' as keyof typeof statuses, version: 1, assigned: true, required: false, defaultValue: '', canceled: false,
    cancelAfterFirstWrite: false, needsComment: false, launchLost: false, statusWriteLost: false, unassignedAtReadback: false, writes: [] as string[],
    gates: [] as string[], run: [] as string[][], fieldValues: [] as unknown[]
  }
  const workflow = () => edges.map(edge => ({
    uuid: edge.uuid, name: edge.uuid, project_uuid: 'project', issue_type_uuid: 'bug-type', issue_type_scope_uuid: 'scope',
    start_status_uuid: edge.source, end_status_uuid: edge.target, condition: null, trigger: null, post_function: [],
    fields: edge.uuid === 'repair' ? [
      { field_uuid: 'tf-comment', type: -1, required: state.needsComment },
      ...(state.required ? [{ field_uuid: 'classification', type: 2, required: true, default_value: state.defaultValue }] : [])
    ] : []
  }))
  const service = new Workbench({ store, vault: { ...store, get: async key => stored.get(key) as string ?? null }, protection: async () => true,
    fetcher: async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith('/users/me')) return Response.json({ uuid: 'owner' })
      if (path.endsWith('/items/graphql')) {
        const { query, variables } = JSON.parse(String(init?.body))
        const taskId = variables.filter.uuid_equal
        const assigned = query.includes('PluginRepairTask')
        if (assigned) assert.deepEqual(variables.filter, { uuid_equal: 'bug', assign_in: ['owner'], issueType_in: ['bug-type'] })
        const task = { uuid: taskId, number: 1, name: '模拟 Bug', project: { uuid: 'project', name: 'Project' },
          issueType: { uuid: 'bug-type', name: '缺陷' }, status: { uuid: state.stage, name: statuses[state.stage] } }
        return Response.json({ data: { tasks: assigned && !state.assigned ? [] : [task] } })
      }
      if (path.endsWith('/issue_types')) return Response.json({
        issue_types: [{ uuid: 'bug-type', name: '缺陷', built_in: true, type: 0, detail_type: 3, default_configs: { default_task_status_configs: [{ status_uuid: 'pending' }] } }]
      })
      if (path.endsWith('/info')) {
        const response = Response.json({
          uuid: path.split('/').at(-2), project_uuid: 'project', issue_type_uuid: 'bug-type', issue_type_scope_uuid: 'scope',
          status_uuid: state.stage, server_update_stamp: state.version, summary: '模拟 Bug', desc_rich: '<p>用于验证的正文</p>', desc: '用于验证的正文', field_values: state.fieldValues
        })
        if (state.unassignedAtReadback && state.stage === 'repairing') state.assigned = false
        return response
      }
      if (path.endsWith('/messages')) return Response.json({ messages: [], has_next: false })
      if (path.endsWith('/attachments')) return Response.json({ attachments: [], has_next: false })
      if (path.endsWith('/transitions')) return Response.json({ transitions: edges.filter(edge => edge.source === state.stage) })
      if (path.endsWith('/stamps/data')) return Response.json({ transition: { transitions: workflow() } })
      if (path.endsWith('/fields')) return Response.json({ fields: [{ uuid: 'classification', name: '分类说明', type: 2, fixed: false, options: null }] })
      if (path.endsWith('/field_configs')) return Response.json({ field_configs: [
        { field_uuid: 'classification', type: 2, project_uuid: 'project', issue_type_uuid: 'bug-type', issue_type_scope_uuid: 'scope', option_configs: null }
      ] })
      if (path.endsWith('/task_statuses')) return Response.json({ task_statuses: Object.entries(statuses).map(([uuid, name]) => ({ uuid, name })) })
      if (path.endsWith('/evaluated_permissions')) return Response.json({ tasks: { bug: { view_tasks: true, update_tasks: true, transit_tasks: true } } })
      if (path.endsWith('/new_transit')) {
        assert.deepEqual(state.gates, ['start'])
        const body = JSON.parse(String(init?.body))
        assert.equal('discussion' in body, false)
        const edge = edges.find(edge => edge.uuid === body.transition_uuid)!
        assert.equal(edge.source, state.stage)
        state.writes.push(edge.uuid)
        state.stage = edge.target as keyof typeof statuses
        state.version++
        state.fieldValues = body.field_values
        if (state.cancelAfterFirstWrite && state.writes.length === 1) state.canceled = true
        if (state.statusWriteLost) return new Response(null, { status: 503 })
        return Response.json({})
      }
      throw Error('Unexpected path: ' + path)
    }
  })
  const cli = new OrcaCli(async (args, cwd) => {
    state.run.push(args)
    assert.deepEqual(args.slice(-2), ['--environment', 'local'])
    if (args[0] === 'project' && args[1] === 'list') return { projects: [{ id: 'local', displayName: 'Project' }] }
    if (args[0] === 'project' && args[1] === 'setups') return { setups: [
      { projectId: 'local', hostId: 'local', setupState: 'ready', kind: 'folder', path: '/fixture/project', repoId: 'fixture' }
    ] }
    if (args[0] === 'agent' && args[1] === 'installed') {
      assert.equal(cwd, '/fixture/project')
      return { agents: [{ id: 'codex', name: 'Codex', default: true }, { id: 'other', name: 'Alternate' }] }
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      assert.deepEqual(state.gates, ['start', 'launch'])
      assert.equal(state.stage, 'repairing')
      assert.equal(args.includes('--focus'), false)
      assert.match(args[args.indexOf('--prompt') + 1]!, /用于验证的正文/)
      if (state.launchLost) throw Error('Lost CLI reply')
      return { outcome: { kind: 'structured', sessionId: 'fixture-session' }, prompt: { outcome: 'journaled', messageId: 'fixture-message' } }
    }
    throw Error('Unexpected CLI command')
  })
  const repair = new RepairWorkflow(service, store, cli, join(root, 'repairs'), undefined, cli.locally())
  const journal = new StatusJournal(join(root, 'status'))
  const actions = new RepairActions(repair, new StatusWorkflow(detailId => service.transitionContext(detailId), journal, true))
  // 用户查看不同的前台 Bug 时，后台仍只处理扫描候选。
  const candidate = await service.bugDetail('team', 'bug')
  const foreground = await service.bugDetail('team', 'foreground')
  const access = await service.repairCacheContext('team')
  const config = configureInput({ team: 'team', projectId: 'project', projectName: 'Project', concurrency: 1, intervalSeconds: 60,
    agentId: null, enabled: true, mode: 'execute' }, Date.now())
  const input: AutoDispatchInput = {
    config, task: candidate.task, scope: access.scope,
    check: () => { if (state.canceled) throw new AppError('stale', '已暂停') },
    beforeStart: async () => { state.gates.push('start') },
    beforeLaunch: async () => { state.gates.push('launch') }
  }
  return { service, repair, journal, input, foreground, state,
    dispatch: (patch: Partial<AutoDispatchInput> = {}) => dispatchAutoRepair(service, actions, { ...input, ...patch }) }
}

test('自动派发复用真实状态路径和账本，默认 Agent 只在本机启动，不替换前台详情', async t => {
  const f = await fixture(t)
  f.state.required = true
  f.state.defaultValue = 'ONES 步骤默认值'
  const receipt = await f.dispatch()
  assert.equal(receipt.sessionId, 'fixture-session')
  assert.equal(receipt.state, 'sent')
  assert.deepEqual(f.state.writes, ['confirm', 'repair'])
  assert.deepEqual(f.state.fieldValues, [{ field_uuid: 'classification', type: 2, value: 'ONES 步骤默认值' }])
  const launches = f.state.run.filter(args => args[0] === 'agent' && args[1] === 'launch')
  assert.equal(launches.length, 1)
  assert.equal(launches[0]![launches[0]!.indexOf('--agent') + 1], 'codex')
  assert.equal((await f.service.repairContext(f.foreground.detailId)).task.id, 'foreground')
  assert.equal(await f.repair.previewLaunchState(f.input.scope, 'bug'), 'recorded')
  await assert.rejects(f.dispatch(), /已有执行记录/)
  assert.deepEqual(f.state.writes, ['confirm', 'repair'])
})

test('转派、缺失必填项、要求评论及容量闸拒绝时不写状态或启动账本', async t => {
  for (const mode of ['assigned', 'required', 'comment', 'capacity']) {
    const f = await fixture(t)
    if (mode === 'assigned') f.state.assigned = false
    if (mode === 'required') f.state.required = true
    if (mode === 'comment') f.state.needsComment = true
    const patch = mode === 'capacity' ? { beforeStart: async () => { throw new AppError('capacity', '容量已满') } } : {}
    await assert.rejects(f.dispatch(patch), /负责人|填写分类说明|要求填写评论|容量已满/)
    assert.deepEqual(f.state.gates, [])
    assert.deepEqual(f.state.writes, [])
    assert.equal(await f.repair.previewLaunchState(f.input.scope, 'bug'), 'none')
  }
})

test('在途步骤回读保留，但暂停或转派后不再发步骤或启动 Agent', async t => {
  const f = await fixture(t)
  f.state.cancelAfterFirstWrite = true
  await assert.rejects(f.dispatch(), /已暂停/)
  assert.deepEqual(f.state.writes, ['confirm'])
  assert.equal((await f.journal.read(f.input.scope, 'bug'))?.state, 'verified')
  assert.equal(await f.repair.previewLaunchState(f.input.scope, 'bug'), 'failed')

  const g = await fixture(t)
  g.state.unassignedAtReadback = true
  await assert.rejects(g.dispatch(), /负责人/)
  assert.deepEqual(g.state.writes, ['confirm', 'repair'])
  assert.equal(await g.repair.previewLaunchState(g.input.scope, 'bug'), 'failed')
})

test('最终容量不足保留状态、不启动；CLI 回执未知保留启动账本且不重发', async t => {
  const f = await fixture(t)
  await assert.rejects(f.dispatch({ beforeLaunch: async () => { throw new AppError('capacity', '容量已满') } }), /容量已满/)
  assert.deepEqual(f.state.writes, ['confirm', 'repair'])
  assert.equal(await f.repair.previewLaunchState(f.input.scope, 'bug'), 'failed')
  assert.equal(f.state.run.some(args => args[1] === 'launch'), false)

  const g = await fixture(t)
  g.state.launchLost = true
  const receipt = await g.dispatch({ config: { ...g.input.config, agentId: 'other' } })
  assert.equal(receipt.state, 'unknown')
  assert.equal(await g.repair.previewLaunchState(g.input.scope, 'bug'), 'unknown')
  await assert.rejects(g.dispatch(), /已有执行记录/)
  const launches = g.state.run.filter(args => args[1] === 'launch')
  assert.equal(launches.length, 1)
  assert.equal(launches[0]![launches[0]!.indexOf('--agent') + 1], 'other')
})

test('状态写入回执未知时，重新读取 Bug 不会重放状态或启动 Agent', async t => {
  const f = await fixture(t)
  f.state.statusWriteLost = true
  await assert.rejects(f.dispatch(), /结果待核实/)
  assert.equal((await f.journal.read(f.input.scope, 'bug'))?.state, 'unknown')
  assert.equal(await f.repair.previewLaunchState(f.input.scope, 'bug'), 'failed')
  const current = await f.service.bugDetail('team', 'bug')
  assert.equal(current.task.status.name, '确认')
  f.state.statusWriteLost = false
  await assert.rejects(f.dispatch(), /候选|待核实|已有执行记录/)
  assert.deepEqual(f.state.writes, ['confirm'])
  assert.equal(f.state.run.some(args => args[1] === 'launch'), false)
})
