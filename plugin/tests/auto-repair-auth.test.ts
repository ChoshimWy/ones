import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { ONES } from '../src/adapters/http.ts'
import { AUTO_REPAIR_CONFIG_KEY, AutoRepair } from '../src/auto-repair.ts'
import { AutoRepairAccessError } from '../src/domain/auto-repair.ts'
import { Workbench } from '../src/service.ts'
import { AppError } from '../src/domain/model.ts'

const token = (value: string) => ({ access_token: value, token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh' })
const teams = [{ id: 'team', name: 'Team' }]
const config = { team: 'team', projectId: 'all', projectName: '', intervalSeconds: 60, concurrency: 1, agentId: 'codex',
  enabled: true, mode: 'execute' as const }

function latch() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { wait, open }
}

/// 真实 Workbench 和队列，只替换 HTTP、凭证库、Orca 项目与派发；永远不触发生产写入。
function fixture(t: TestContext) {
  const values = new Map<string, unknown>([
    ['session.ones', JSON.stringify({ token: 'original', refreshToken: 'refresh', userId: 'owner', teams, label: 'Owner', expiresAt: Date.now() + 3600000 })],
    ['session.coho', JSON.stringify({ token: 'coho', principal: 'coho-user', label: 'Coho', expiresAt: null })]
  ])
  const store = {
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: unknown) => { values.set(key, value) },
    delete: async (key: string) => { values.delete(key) }
  }
  const state = {
    loginAs: 'owner',
    refreshes: 0,
    refresh: async () => Response.json(token('renewed')),
    pageFault: async (_after: string) => undefined as Response | undefined,
    pageReads: [] as { token: string | null; after: string }[],
    failures: [] as string[],
    dispatches: [] as string[],
    dispatchFault: undefined as AppError | undefined
  }
  const service = new Workbench({
    store,
    vault: { ...store, get: async key => (values.get(key) as string | undefined) ?? null },
    protection: async () => true,
    fetcher: async (url, init) => {
      const path = new URL(String(url)).pathname
      const bearer = new Headers(init?.headers).get('Authorization')
      if (path === '/identity/oauth/token') {
        const form = new URLSearchParams(String(init?.body))
        if (form.get('grant_type') === 'refresh_token') {
          state.refreshes++
          return state.refresh()
        }
        return Response.json(token('logged-in'))
      }
      if (path.endsWith('/users/me')) {
        const user = bearer === 'Bearer logged-in' ? state.loginAs : 'owner'
        return Response.json({ uuid: user, email: `${user}@example.test` })
      }
      if (path.endsWith('/issue_types')) {
        return Response.json({ issue_types: [{ uuid: 'bug-type', name: '缺陷', built_in: true, type: 0, detail_type: 3,
          default_configs: { default_task_status_configs: [{ status_uuid: 'pending' }] } }] })
      }
      if (path.endsWith('/items/graphql')) {
        const after = JSON.parse(JSON.parse(String(init?.body)).query.match(/after:(".*?"),/)![1]) as string
        state.pageReads.push({ token: bearer, after })
        const failure = await state.pageFault(after)
        if (failure) return failure
        const number = after ? 2 : 1
        return Response.json({ data: { buckets: [{ tasks: [{
          uuid: `bug-${number}`, name: 'Fixture', number, project: { uuid: 'project', name: 'Project' },
          issueType: { uuid: 'bug-type', name: '缺陷' }, status: { uuid: 'pending', name: '待处理' }
        }], pageInfo: { hasNextPage: !after, endCursor: 'second', unstable: false } }] } })
      }
      if (path.endsWith('/login_support')) return Response.json({ org_uuid: 'org' })
      if (path.endsWith('/encryption_cert')) {
        const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
          publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
        return Response.json({ public_key: publicKey })
      }
      if (path === '/identity/api/login') return Response.json({ org_users: [
        { org: { org_uuid: 'org', region_uuid: 'region' }, org_user: { org_user_uuid: state.loginAs } }
      ] })
      if (path === '/identity/authorize') {
        const nonce = new URLSearchParams(String(init?.body)).get('state')!
        return new Response(null, { status: 302, headers: { Location: `${ONES}/auth/authorize/callback?code=fixture&state=${nonce}` } })
      }
      if (path.endsWith('/token_info')) return Response.json({ teams: [{ uuid: 'team', name: 'Team' }] })
      assert.fail('请求了白名单外的虚构端点')
    }
  })
  const scheduler = new AutoRepair({
    scopeContext: (team, signal, local) => service.autoRepairScopeContext(team, signal, local),
    listContext: (team, scope) => service.repairListContext(team, undefined, scope),
    store,
    installedAgents: async () => ({ agents: [{ id: 'codex', name: 'Codex', preferred: true }] }),
    sessions: async () => ({ sessions: [], truncated: false }),
    projects: async () => [{ id: 'repo', name: 'Project' }],
    launchState: async () => 'none',
    onAccessFailure: (stage, code) => { state.failures.push(`${stage}:${code}`) },
    dispatch: async ({ task }) => {
      state.dispatches.push(task.id)
      throw state.dispatchFault ?? new AppError('scope', '模拟阻断，未写入')
    }
  })
  t.after(() => scheduler.stop())
  const settled = async () => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const status = await scheduler.status('team')
      if (!status.running) return status
      await new Promise(resolve => setImmediate(resolve))
    }
    throw new Error('虚构扫描未在时限内结束')
  }
  const login = async (user: string) => {
    state.loginAs = user
    await service.login({ site: 'ones', account: `${user}@example.test`, password: 'fixture', httpAcknowledged: true })
    await scheduler.syncAccount()
    return settled()
  }
  return { scheduler, values, state, service, settled, login }
}

test('auto auth: late page 401 reuses the Bug list renewal without revoking or reusing the cursor', async t => {
  const f = fixture(t)
  f.state.pageFault = async after => after === 'second' ? new Response(null, { status: 401 }) : undefined
  await f.scheduler.configure(config)
  const failed = await f.settled()
  assert.equal(failed.accessWait, 'retry')
  assert.equal(failed.reapprovalRequired, false)
  assert.deepEqual(failed.items, [])
  assert.deepEqual(f.state.dispatches, [])
  assert.deepEqual(f.state.failures, ['team-list:auth'])
  assert.equal(f.state.refreshes, 0, '面板状态轮询不得启动续期')
  assert.equal((await f.scheduler.status()).config, null, '无团队面板不得读取保存的配置')
  assert.equal((await f.scheduler.status()).canPause, true)
  assert.equal((await f.scheduler.status('other')).canPause, undefined)
  const stored = f.values.get(AUTO_REPAIR_CONFIG_KEY)

  f.state.pageFault = async () => undefined
  await f.service.bugs('team')
  assert.equal((await f.scheduler.status('team')).accessWait, 'retry', '前台读成功不能替后台确认队列')
  f.state.pageReads.length = 0
  const recovered = await f.scheduler.tick('team')
  assert.equal(recovered.accessWait, undefined)
  assert.equal(recovered.coverage, 'reconciled')
  assert.equal(recovered.config?.agentId, 'codex')
  assert.deepEqual(f.state.pageReads, [{ token: 'Bearer renewed', after: '' }, { token: 'Bearer renewed', after: 'second' }])
  assert.equal(f.state.refreshes, 1)
  assert.equal(f.values.get(AUTO_REPAIR_CONFIG_KEY), stored)
})

test('auto auth: background alone renews 401 and keeps the original authorization', async t => {
  const f = fixture(t)
  f.state.pageFault = async () => new Response(null, { status: 401 })
  await f.scheduler.configure(config)
  await f.settled()
  f.state.pageFault = async () => undefined
  const result = await f.scheduler.tick('team')
  assert.equal(f.state.refreshes, 1)
  assert.equal(result.config?.enabled, true)
  assert.equal(result.reapprovalRequired, false)
  assert.equal(result.coverage, 'reconciled')
})

test('auto auth: invalid grant waits for same-account login; a different account revokes', async t => {
  for (const user of ['owner', 'replacement']) {
    const f = fixture(t)
    f.state.pageFault = async () => new Response(null, { status: 401 })
    f.state.refresh = async () => Response.json({ error: 'invalid_grant' }, { status: 400 })
    await f.scheduler.configure(config)
    await f.settled()
    const waiting = await f.scheduler.tick('team')
    assert.equal(waiting.accessWait, 'login')
    assert.equal(waiting.reapprovalRequired, false)
    assert.deepEqual(f.state.dispatches, [])
    f.state.pageFault = async () => undefined

    const result = await f.login(user)
    assert.equal(result.reapprovalRequired, user !== 'owner')
    if (user === 'owner') {
      assert.equal(result.accessWait, undefined)
      assert.equal(result.config?.enabled, true)
    } else {
      assert.equal(result.config, null)
      assert.deepEqual(result.items, [])
      assert.deepEqual(f.state.dispatches, [])
    }
  }
})

test('auto auth: an in-flight renewal cannot undo explicit pause or logout', async t => {
  for (const action of ['pause', 'logout']) {
    const f = fixture(t)
    f.state.pageFault = async () => new Response(null, { status: 401 })
    await f.scheduler.configure(config)
    await f.settled()
    const inFlight = latch(), release = latch()
    f.state.refresh = async () => {
      inFlight.open()
      await release.wait
      return Response.json(token('renewed'))
    }
    const scan = f.scheduler.tick('team')
    await inFlight.wait
    try {
      if (action === 'pause') await f.scheduler.pause()
      else await Promise.all([f.service.logout('ones'), f.scheduler.revokeAccess('已退出 ONES')])
    } finally {
      release.open()
    }
    const status = await scan
    assert.equal(status.config?.enabled ?? false, false)
    assert.equal(status.reapprovalRequired, action === 'logout')
    assert.equal(status.accessWait, undefined)
    assert.deepEqual(f.state.dispatches, [])
    f.state.pageFault = async () => undefined
    const afterLogin = await f.login('owner')
    assert.equal(afterLogin.config?.enabled ?? false, false)
    assert.equal(afterLogin.reapprovalRequired, action === 'logout')
    assert.deepEqual(f.state.dispatches, [])
  }
})

test('auto auth: a late 403 from the previous session cannot revoke the refreshed owner', async t => {
  const f = fixture(t)
  const inFlight = latch(), release = latch()
  f.state.pageFault = async () => {
    inFlight.open()
    await release.wait
    return new Response(null, { status: 403 })
  }
  await f.scheduler.configure(config)
  await inFlight.wait
  try {
    await f.service.login({ site: 'ones', account: 'owner@example.test', password: 'fixture', httpAcknowledged: true })
    await f.scheduler.syncAccount()
  } finally {
    release.open()
  }
  const status = await f.settled()
  assert.equal(status.reapprovalRequired, false)
  assert.equal(status.accessWait, 'retry')
  assert.deepEqual(f.state.failures, ['lease:stale'])
  assert.deepEqual(f.state.dispatches, [])
  f.state.pageFault = async () => undefined
  assert.equal((await f.scheduler.tick('team')).config?.enabled, true)
})

test('auto auth: Coho change and per-Bug forbidden do not revoke the ONES queue', async t => {
  const f = fixture(t)
  f.state.pageFault = async after => {
    if (after === 'second') await f.service.logout('coho')
    return undefined
  }
  f.state.dispatchFault = new AutoRepairAccessError('bug', 'forbidden')
  await f.scheduler.configure(config)
  const status = await f.settled()
  assert.equal(status.reapprovalRequired, false)
  assert.equal(status.coverage, 'reconciled')
  assert.deepEqual(status.items.map(item => item.state), ['skipped', 'skipped'])
  assert.deepEqual(f.state.dispatches, ['bug-1', 'bug-2'])
})
