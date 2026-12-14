import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  AUTO_REPAIR_STATUSES,
  configureInput,
  inAutoRepairScope,
  limitAutoRepairQueue,
  readAutoRepairConfig,
  sessionCounts,
  sortAutoRepairItems,
  type AutoRepairItem
} from '../src/domain/auto-repair.ts'
import type { Task } from '../src/domain/model.ts'

const task = (id: string, number: number, projectId = 'ones-project', status = '待处理'): Task => ({
  id,
  number,
  name: `Bug ${number}`,
  project: { id: projectId, name: projectId },
  issueType: { id: 'bug', name: '缺陷' },
  status: { id: status, name: status }
})
const config = (overrides: Partial<Parameters<typeof configureInput>[0]> = {}) =>
  configureInput({
    team: 'team',
    projectId: 'all',
    projectName: '',
    concurrency: 3,
    intervalSeconds: 60,
    agentId: null,
    enabled: true,
    ...overrides
  }, 1)
const item = (number: number, state: 'queued' | 'skipped'): AutoRepairItem => ({
  taskId: `task-${number}`,
  number,
  name: `Bug ${number}`,
  projectId: 'ones-project',
  projectName: 'ONES 项目',
  status: '待处理',
  state,
  reason: state === 'skipped' ? '项目未映射' : '',
  discoveredAt: 1
})

test('auto repair config: fixed statuses, bounded concurrency and interval', () => {
  const value = config()
  assert.deepEqual(value.statuses, [...AUTO_REPAIR_STATUSES])
  assert.equal(value.mode, 'preview')
  assert.equal(value.enabled, true)
  for (const concurrency of [1, 4, 12, 100]) {
    const saved = config({ concurrency })
    assert.equal(readAutoRepairConfig(saved)?.concurrency, concurrency)
  }
  for (const concurrency of [0, -1, 101, 2.5, NaN, Infinity]) {
    assert.throws(() => config({ concurrency }))
    assert.equal(readAutoRepairConfig({ ...value, concurrency }), null)
  }
  for (const intervalSeconds of [29, 301, 60.5]) assert.throws(() => config({ intervalSeconds }))
  assert.throws(() => config({ team: '' }))
  assert.throws(() => config({ projectId: 'not valid!' }))
})

test('auto repair config: stored data is rejected instead of partially reused', () => {
  const valid = config({ projectId: 'p1', projectName: '项目一' })
  assert.deepEqual(readAutoRepairConfig(JSON.parse(JSON.stringify(valid))), valid)
  assert.equal(readAutoRepairConfig({ ...valid, schema: 2 }), null)
  assert.deepEqual(readAutoRepairConfig({ ...valid, statuses: ['已关闭'] })?.statuses, [...AUTO_REPAIR_STATUSES])
  assert.equal(readAutoRepairConfig({ ...valid, projectName: '' }), null)
  assert.equal(readAutoRepairConfig(null), null)
})

test('auto repair config: follows Orca for prior settings and strictly validates a pinned Agent id', () => {
  const { agentId, ...prior } = config({ projectId: 'p1', projectName: '项目一' })
  assert.equal(agentId, null)
  assert.deepEqual(readAutoRepairConfig(prior), { ...prior, agentId: null })
  const pinned = config({ agentId: 'custom_agent-2' })
  assert.deepEqual(readAutoRepairConfig(pinned), pinned)
  for (const invalid of ['', 'bad id', '--agent=foo', 12]) {
    assert.equal(readAutoRepairConfig({ ...prior, agentId: invalid }), null)
    assert.throws(() => config({ agentId: invalid as string }), /Agent/)
  }
})

test('auto repair scope: project and default status only', () => {
  assert.equal(inAutoRepairScope(task('a', 1), config()), true)
  assert.equal(inAutoRepairScope(task('a', 1, 'ones-project', '重新打开'), config()), true)
  assert.equal(inAutoRepairScope(task('a', 1, 'ones-project', '修复中'), config()), false)
  assert.equal(inAutoRepairScope(task('a', 1, 'other'), config({ projectId: 'ones-project', projectName: 'ONES 项目' })), false)
  assert.equal(inAutoRepairScope(task('a', 1, 'ones-project'), config({ projectId: 'ones-project', projectName: 'ONES 项目' })), true)
})

test('auto repair queue: sorted by number and keeps queued items first', () => {
  const sorted = sortAutoRepairItems([item(3, 'skipped'), item(1, 'queued'), item(2, 'queued')])
  assert.deepEqual(sorted.map(row => row.number), [1, 2, 3])
  const limited = limitAutoRepairQueue([item(5, 'skipped'), item(4, 'skipped'), item(3, 'queued')], 2)
  assert.deepEqual(limited.map(row => [row.number, row.state]), [[3, 'queued'], [4, 'skipped']])
})

test('auto repair sessions: only working counts toward the limit', () => {
  assert.deepEqual(sessionCounts([
    { state: 'working' },
    { state: 'working' },
    { state: 'blocked' },
    { state: 'waiting' },
    { state: 'done' }
  ]), { working: 2, blocked: 1, waiting: 1 })
})
