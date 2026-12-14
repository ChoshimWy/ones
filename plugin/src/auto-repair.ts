import {
  AUTO_REPAIR_QUEUE_LIMIT,
  AutoRepairAccessError,
  autoRepairItem,
  configureInput,
  inAutoRepairScope,
  limitAutoRepairQueue,
  readAutoRepairConfig,
  sessionCounts,
  type AutoRepairConfig,
  type AutoRepairAccessStage,
  type AutoRepairConfigureInput,
  type AutoRepairItem,
  type AutoRepairStatus
} from './domain/auto-repair.ts'
import { projectMappingKey, resolveProjectMapping, type ProjectMapping } from './domain/project-mapping.ts'
import { AppError, requireThat, type Option, type Task, type TaskPage } from './domain/model.ts'
import { AutoCapacity } from './auto-capacity.ts'
import type { InstalledAgents, LaunchReceipt, SessionRow, TerminalPane } from './adapters/orca-cli.ts'

export const AUTO_REPAIR_CONFIG_KEY = 'auto-repair.authorization.v1'
const FULL_SCAN_INTERVAL = 10 * 60 * 1000
const SESSION_CACHE_TTL = 10_000
const PAGE_LIMIT = 100
const ITEM_LIMIT = 5000
const BYTE_LIMIT = 8 * 1024 * 1024

type ScopeContext = { scope: string; check(): void }
type ListContext = ScopeContext & { readPage(after: string): Promise<TaskPage> }
export type PreviewLaunchState = 'none' | 'recorded' | 'failed' | 'unknown'
type Sessions = SessionRow[]

export type AutoDispatchInput = {
  config: AutoRepairConfig
  scope: string
  task: Task
  check(): void
  beforeStart(projectId: string): Promise<void>
  beforeLaunch(projectId: string): Promise<void>
}

export type AutoRepairDependencies = {
  dispatch(input: AutoDispatchInput): Promise<LaunchReceipt>
  listContext(team: string, scope: string): Promise<ListContext>
  scopeContext(team: string, signal?: AbortSignal, local?: boolean): Promise<ScopeContext>
  launchState(scope: string, taskId: string): Promise<PreviewLaunchState>
  projects(): Promise<Option[]>
  installedAgents(): Promise<InstalledAgents>
  sessions(): Promise<{ sessions: Sessions; truncated: boolean }>
  liveTerminalPane?(handle: string): Promise<TerminalPane | undefined>
  workspaceProject?(worktreeId: string): Promise<string | null>
  store: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
  now?: () => number
  onStatus?(status: AutoRepairStatus): void
  onAccessFailure?(stage: AutoRepairAccessStage, code: string): void
}

type Authorization = { config: AutoRepairConfig; scope: string; revoked: boolean }
type SessionView = { sessions: Sessions | null; error: string }
type ScanResult = {
  tasks: Map<string, Task>
  items: AutoRepairItem[]
  lastScanAt: number
  lastFullScanAt: number | null
  incomplete: boolean
  sourceProject?: Option
}

const launchReasons = {
  recorded: '已有执行记录',
  failed: '上次执行失败，请手动确认重试',
  unknown: '启动结果待核对'
} satisfies Record<Exclude<PreviewLaunchState, 'none'>, string>

/// 持久化账号授权、设置与未核实的会话占用，不持久化候选 Bug。重启、改配置或权限撤销时不复用旧队列。
export class AutoRepair {
  private unsavedPause?: Authorization
  private authorization?: Authorization
  private result?: ScanResult
  private lastFullAttemptAt?: number
  private timer?: ReturnType<typeof setInterval>
  private activeScan?: Promise<void>
  private loading?: Promise<void>
  private changes: Promise<unknown> = Promise.resolve()
  private closed = false
  private deferred = new Map<string, { until: number; reason: string }>()
  private lastError = ''
  private scanFailed = false
  /// 等待会话核对不等于撤销；只在完整新读取后解除。
  private accessWait?: AutoRepairStatus['accessWait']
  private projectsAvailable = true
  private sessionsCache?: { current: Authorization | undefined; at: number; view: SessionView }
  private sessionsFlight?: { current: Authorization | undefined; promise: Promise<SessionView> }

  private capacity: AutoCapacity

  constructor(private deps: AutoRepairDependencies) {
    this.capacity = new AutoCapacity(deps.store, () => deps.sessions(),
      async handle => deps.liveTerminalPane?.(handle), async id => deps.workspaceProject?.(id))
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private load(): Promise<void> {
    return this.loading ??= this.deps.store.get(AUTO_REPAIR_CONFIG_KEY).then(value => {
      this.authorization = readAuthorization(value)
    }).catch(error => {
      this.loading = undefined
      throw error
    })
  }

  private change<T>(action: () => Promise<T>): Promise<T> {
    const pending = this.changes.then(action)
    this.changes = pending.catch(() => {})
    return pending
  }

  private schedule(): void {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    const authorization = this.authorization
    if (this.closed || !authorization?.config.enabled || authorization.revoked) return
    this.timer = setInterval(() => { void this.tick().catch(() => {}) }, authorization.config.intervalSeconds * 1000)
  }

  async start(): Promise<void> {
    await this.load()
    this.schedule()
    if (this.authorization?.config.enabled) await this.tick()
    else this.refreshStatusBar()
  }

  stop(): void {
    this.closed = true
    this.schedule()
  }

  async configure(input: AutoRepairConfigureInput, signal?: AbortSignal): Promise<AutoRepairStatus> {
    await this.load()
    const config = configureInput(input, this.now())
    const next = await this.change(async () => {
      signal?.throwIfAborted()
      const context = await this.deps.scopeContext(config.team, signal)
      context.check()
      const current = this.authorization
      const owned = current && !current.revoked && current.scope === context.scope && current.config.team === config.team
      if (!config.enabled && config.mode === 'execute') {
        requireThat(owned && current.config.mode === 'execute', 'confirm', '请先明确启用自动修复。')
      }
      const enablingExecution = config.mode === 'execute' && config.enabled
      if (enablingExecution || (config.agentId !== null && (!owned || current.config.agentId !== config.agentId))) {
        const { agents } = await this.deps.installedAgents().catch(() => {
          throw new AppError('cli', '无法核实本机 Orca Agent 清单，未保存新的指定 Agent。')
        })
        context.check()
        requireThat(config.agentId === null ? agents.filter(agent => agent.preferred).length === 1 : agents.some(agent => agent.id === config.agentId),
          'input', '所选 Agent 已不可用或 Orca 没有唯一的默认 Agent，请重新选择。')
      }
      if (!config.enabled && owned && !current.config.enabled) config.pausedReason = current.config.pausedReason
      const authorization = { config, scope: context.scope, revoked: false }
      await this.deps.store.set(AUTO_REPAIR_CONFIG_KEY, authorization)
      this.authorization = authorization
      this.clearResult()
      this.schedule()
      return authorization
    })
    await this.activeScan
    if (this.isCurrent(next) && config.enabled) return this.trigger(next)
    return this.status(config.team)
  }

  private trigger(current: Authorization) {
    if (current.config.mode === 'preview') return this.tick(current.config.team)
    // 不让面板 RPC 等待整个远端状态流转或附件下载；暂停始终可用。
    void this.tick(current.config.team).catch(() => {})
    return this.status(current.config.team)
  }

  async requestScan(team?: string) {
    await this.load()
    if (this.authorization?.config.mode !== 'execute') return this.tick(team)
    void this.tick(team).catch(() => {})
    return this.status(team)
  }

  async acknowledgeCapacity(team: string, token: string) {
    await this.load()
    const current = this.authorization
    requireThat(current && !current.revoked && current.config.team === team && !current.config.enabled && current.config.mode === 'execute', 'scope', '请先暂停当前团队的自动修复。')
    const access = await this.checkAccess(current)
    await this.change(async () => {
      requireThat(access && this.isCurrent(current) && !this.activeScan, 'busy', '请等待当前派发结束后重新核对。')
      access.check()
      await this.capacity.acknowledge(token)
    })
    return this.status(team)
  }

  async pause(reason?: string, team?: string): Promise<AutoRepairStatus> {
    await this.load()
    await this.change(async () => {
      const current = this.authorization
      requireThat(current, 'stale', '还没有自动修复配置。')
      requireThat(!team || team === current.config.team, 'input', '队列配置属于另一个团队。')
      const paused = typeof reason === 'string' ? reason.trim().slice(0, 200) : ''
      const next = { ...current, config: { ...current.config, enabled: false, pausedReason: paused || '已暂停', updatedAt: this.now() } }
      // 停止尚未发出的操作不依赖磁盘成功；存储失败必须告知重启风险。
      this.authorization = next
      if (this.accessWait) this.lastError = ''
      this.accessWait = undefined
      this.schedule()
      try { await this.deps.store.set(AUTO_REPAIR_CONFIG_KEY, next) }
      catch {
        this.unsavedPause = next
        throw new AppError('storage', '本次会话已暂停，但无法保存；重启 Orca 前请重试保存暂停状态。')
      }
    })
    this.refreshStatusBar()
    return this.status(team)
  }

  async resume(team?: string): Promise<AutoRepairStatus> {
    await this.load()
    const current = this.authorization
    requireThat(current && !current.revoked, 'stale', '请在「我的 Bug」重新启用队列。')
    requireThat(!team || team === current.config.team, 'input', '队列配置属于另一个团队。')
    const access = await this.checkAccess(current, false)
    requireThat(access, 'stale', this.authorization?.revoked
      ? '账号或权限已变化，请在「我的 Bug」重新启用。'
      : '尚未核实 ONES 会话，请检查连接或登录后继续。')
    const next = await this.change(async () => {
      requireThat(this.isCurrent(current), 'stale', '队列配置已变化，请刷新。')
      access.check()
      const resumed = { ...current, config: { ...current.config, enabled: true, pausedReason: '', updatedAt: this.now() } }
      await this.deps.store.set(AUTO_REPAIR_CONFIG_KEY, resumed)
      this.authorization = resumed
      this.clearResult()
      this.schedule()
      return resumed
    })
    await this.activeScan
    if (this.isCurrent(next)) return this.trigger(next)
    return this.status(current.config.team)
  }

  async syncAccount(): Promise<void> {
    await this.load()
    const current = this.authorization
    if (!current || current.revoked) return
    const access = await this.checkAccess(current)
    if (access && current.config.enabled) void this.tick(current.config.team).catch(() => {})
    this.refreshStatusBar()
  }

  async revokeAccess(reason: string): Promise<void> {
    await this.load()
    await this.revoke(reason)
    if (this.authorization) this.refreshStatusBar()
  }

  async tick(team?: string): Promise<AutoRepairStatus> {
    await this.load()
    const current = this.authorization
    if (this.activeScan || !current || !this.isCurrent(current) || current.revoked || !current.config.enabled
      || (team && team !== current.config.team)) return this.status(team)
    const scan = this.scan(current).catch(async error => {
      if (!this.isCurrent(current)) return
      if (error instanceof AutoRepairAccessError && error.revoked) {
        await this.revokeAccessFailure(error, current)
        return
      }

      const accessFailure = error instanceof AutoRepairAccessError ? error
        : error instanceof AppError && error.code === 'auth' ? new AutoRepairAccessError('lease', error.code) : undefined
      if (accessFailure) {
        this.deps.onAccessFailure?.(accessFailure.stage, accessFailure.code)
        // 不暴露旧账号快照，也不复用上轮分页；下一轮从第一页全量核对。
        this.result = undefined
        this.lastFullAttemptAt = undefined
        this.accessWait = accessFailure.wait
      }
      this.scanFailed = true
      this.lastError = failure(accessFailure ?? error, '自动检查失败，未更新队列。')
    })
    this.activeScan = scan
    try { await scan } finally { this.activeScan = undefined }
    this.refreshStatusBar()
    return this.status(team ?? current.config.team)
  }

  /// 无团队的面板只看到可安全显示的等待/暂停状态；仅 Worker 状态栏可查看全局配置。
  async status(team?: string, internal = false): Promise<AutoRepairStatus> {
    await this.load()
    const current = this.authorization
    const teamMismatch = !!team && !!current && team !== current.config.team
    const capacityHold = current?.config.mode === 'execute' && !this.activeScan ? await this.capacity.token() : undefined
    const sessionView = teamMismatch ? { sessions: null, error: '' } : await this.readSessions(current)
    // 最后核对账号，避免慢速会话查询期间切换账户后仍返回之前的 Bug。
    const access = !!team && !!current && !teamMismatch && await this.checkAccess(current)
    let visible = !!access && this.isCurrent(current)
    if (access && visible) {
      try { access.check() } catch { visible = false }
    }
    const snapshot = visible && !this.accessWait ? this.result : undefined
    const latest = this.authorization
    const related = !!latest && (!team || team === latest.config.team)
    const config = internal ? latest?.config ?? null : visible && latest === current ? current?.config ?? null : null
    const accessWait = related && latest.config.enabled ? this.accessWait : undefined
    const items = snapshot?.items ?? []
    const sessions = latest === current && (!current || visible || internal) ? sessionView.sessions : null
    const counts = sessionCounts(sessions ?? [])
    return {
      mode: config?.mode ?? 'preview',
      ...(visible && current && this.unsavedPause === current ? { pauseUnsaved: true } : {}),
      ...(visible && capacityHold ? { capacityHold } : {}),
      ...(accessWait ? { accessWait } : {}),
      ...(related && latest.config.enabled ? { canPause: true } : {}),
      config,
      running: this.activeScan !== undefined,
      ...counts,
      sessionsKnown: sessions !== null,
      atCapacity: sessions !== null && counts.working >= (config?.concurrency ?? 3),
      queued: items.filter(item => item.state === 'queued').length,
      skipped: items.filter(item => item.state === 'skipped').length,
      matched: snapshot?.tasks.size ?? 0,
      coverage: visible && latest === current && this.scanFailed ? 'stale'
        : !snapshot ? 'unchecked' : snapshot.incomplete ? 'incomplete' : 'reconciled',
      reapprovalRequired: related && latest.revoked,
      items,
      lastScanAt: snapshot?.lastScanAt ?? null,
      lastFullScanAt: snapshot?.lastFullScanAt ?? null,
      lastError: related && latest.revoked ? [latest.config.pausedReason, this.lastError].filter(Boolean).join(' ')
        : accessWait || visible || internal ? this.lastError || sessionView.error : '',
      cliAvailable: this.projectsAvailable && sessions !== null,
      teamMismatch
    }
  }

  private emit(status: AutoRepairStatus): void {
    this.deps.onStatus?.(status)
  }

  private refreshStatusBar(): void {
    void this.status(undefined, true).then(status => this.emit(status)).catch(() => {})
  }

  private isCurrent(current: Authorization | undefined): boolean {
    return !this.closed && this.authorization === current
  }

  private clearResult(): void {
    this.result = undefined
    this.invalidateSessions()
    this.deferred.clear()
    this.lastFullAttemptAt = undefined
    this.lastError = ''
    this.scanFailed = false
    this.accessWait = undefined
  }

  /// 轮询只验证本地身份，不触发续期、不清除等待态。
  private async checkAccess(current: Authorization, local = true): Promise<ScopeContext | null> {
    if (!this.isCurrent(current) || current.revoked) return null
    try {
      const context = await this.deps.scopeContext(current.config.team, undefined, local)
      context.check()
      if (context.scope !== current.scope) throw new AutoRepairAccessError('scope', 'identity')
      return this.isCurrent(current) ? context : null
    } catch (error) {
      if (error instanceof AutoRepairAccessError && error.revoked && this.isCurrent(current)) {
        await this.revokeAccessFailure(error, current)
      }
      return null
    }
  }

  /// 记录阶段与内部错误码，不把原请求或账号上下文带入日志。
  private async revokeAccessFailure(error: AutoRepairAccessError, current: Authorization): Promise<void> {
    this.deps.onAccessFailure?.(error.stage, error.code)
    await this.revoke(error.message, current)
  }

  private revoke(reason: string, expected?: Authorization): Promise<void> {
    return this.change(async () => {
      const current = this.authorization
      if (!current || current.revoked || (expected && !this.isCurrent(expected))) return
      const next = { ...current, revoked: true, config: { ...current.config, enabled: false, pausedReason: reason, updatedAt: this.now() } }
      this.authorization = next
      this.clearResult()
      this.schedule()
      await this.deps.store.set(AUTO_REPAIR_CONFIG_KEY, next).catch(() => {
        this.lastError = '本次会话已撤销队列授权，但无法保存；请在重启前核对。'
      })
    })
  }

  private async scan(current: Authorization): Promise<void> {
    const { config, scope } = current
    // 在任何 ONES 列表请求前核对当前账号；已授权账号才允许读取缺陷。
    const access = await this.deps.scopeContext(config.team)
    if (!this.isCurrent(current)) return
    access.check()
    if (access.scope !== scope) throw new AutoRepairAccessError('scope', 'identity')
    const context = await this.deps.listContext(config.team, scope)
    if (context.scope !== scope) throw new AutoRepairAccessError('scope', 'identity')
    if (!this.isCurrent(current)) return
    let projects: Option[]
    try {
      projects = await this.deps.projects()
      requireThat(new Set(projects.map(project => project.id)).size === projects.length, 'partial', 'Orca 项目列表不完整。')
      this.projectsAvailable = true
    } catch (error) {
      if (this.isCurrent(current)) this.projectsAvailable = false
      throw error
    }
    if (!this.isCurrent(current)) return
    const full = this.lastFullAttemptAt === undefined || this.now() - this.lastFullAttemptAt >= FULL_SCAN_INTERVAL
    const page = await this.readTasks(context, full, current)
    if (!page || !this.isCurrent(current)) return
    const reconciled = full && page.complete
    const tasks = !reconciled ? new Map(this.result?.tasks) : new Map<string, Task>()
    for (const task of page.tasks.values()) {
      if (inAutoRepairScope(task, config)) tasks.set(task.id, task)
      else tasks.delete(task.id)
    }
    const ordered = [...tasks.values()].sort((a, b) => a.number - b.number || a.id.localeCompare(b.id))
    const saturated = ordered.length > ITEM_LIMIT
    const retained = ordered.slice(0, ITEM_LIMIT)
    const sourceProject = config.projectId === 'all' ? undefined
      : ([...page.tasks.values()].find(task => task.project.id === config.projectId)?.project ?? this.result?.sourceProject)
    const items = await this.evaluate(scope, projects, retained, current)
    if (!this.isCurrent(current)) return
    context.check()
    const now = this.now()
    this.result = {
      tasks: new Map(retained.map(task => [task.id, task])),
      items,
      lastScanAt: now,
      lastFullScanAt: reconciled ? now : this.result?.lastFullScanAt ?? null,
      incomplete: saturated || (!reconciled && (full || this.result?.incomplete !== false)),
      ...(sourceProject ? { sourceProject } : {})
    }
    this.invalidateSessions()
    if (full) this.lastFullAttemptAt = now
    this.scanFailed = false
    this.accessWait = undefined
    this.lastError = page.warning
    if (config.mode === 'execute') await this.dispatchQueued(current, context, tasks, items, projects)
  }

  private async dispatchQueued(current: Authorization, context: ScopeContext, tasks: Map<string, Task>, items: AutoRepairItem[], projects: Option[]) {
    const check = () => {
      requireThat(this.isCurrent(current) && current.config.enabled && !current.revoked, 'stale', '自动修复已暂停或授权已变化。')
      context.check()
    }
    const limit = current.config.concurrency
    let projectId: string | null
    try { projectId = await this.capacityProject(current, projects) }
    catch (error) {
      if (this.isCurrent(current)) this.lastError = failure(error, '无法核实自动修复项目映射，暂不派发。')
      return
    }
    const checkProject = (actualProjectId: string) => requireThat(projectId === null || actualProjectId === projectId,
      'capacity', '自动修复目标项目与容量检查范围不一致，等待下次检查。')
    const hasRoom = async () => {
      try { await this.capacity.check(limit, projectId); return true }
      catch (error) {
        if (this.isCurrent(current)) this.lastError = failure(error, '无法核实本机 Agent 容量，未派发。')
        return false
      }
    }
    // 即使没有新候选也及时核销已出现在宿主清单中的回执。
    if (!await hasRoom()) return
    let launched = 0
    let inspected = 0
    for (const item of items) {
      if (item.state !== 'queued' || !this.isCurrent(current)) continue
      if (launched >= limit || inspected >= 2 * limit) break
      inspected++
      check()
      let token: string | undefined
      let mayHaveLaunched = false
      try {
        const receipt = await this.deps.dispatch({
          config: current.config, scope: current.scope, task: tasks.get(item.taskId)!, check,
          beforeStart: async actualProjectId => {
            check()
            checkProject(actualProjectId)
            await this.capacity.check(limit, projectId)
            check()
            token = await this.capacity.reserve()
            check()
          },
          beforeLaunch: async actualProjectId => {
            requireThat(token, 'storage', '自动派发尚未预留容量。')
            checkProject(actualProjectId)
            await this.capacity.check(limit, projectId, token)
            check()
            mayHaveLaunched = true
          }
        })
        requireThat(token && mayHaveLaunched, 'pending', '已有执行记录，未再次派发。')
        const canReconcile = await this.capacity.record(token, receipt)
        launched++
        item.state = receipt.state === 'unknown' ? 'skipped' : 'dispatched'
        item.reason = receipt.state === 'sent' ? '已发送给 Agent'
          : receipt.state === 'terminal' ? canReconcile ? '已启动终端' : '已启动终端，需核对会话'
          : '启动结果待核对'
        if (!canReconcile || !await hasRoom()) break
      } catch (error) {
        // 未进入 CLI 启动边界，可释放容量；按 Bug 的失败/防重记录仍由原账本负责。
        if (token && !mayHaveLaunched) await this.capacity.acknowledge(token)
        if (!this.isCurrent(current)) break
        if (error instanceof AutoRepairAccessError && (error.revoked || error.stage !== 'bug' ||
          ['auth', 'network', 'rate_limit'].includes(error.code))) throw error
        if (error instanceof AppError && error.code === 'auth') throw error
        if (!token && error instanceof AppError && error.code === 'capacity') { this.lastError = error.message; break }
        item.state = 'skipped'
        if (error instanceof AutoRepairAccessError) this.deps.onAccessFailure?.(error.stage, error.code)
        item.reason = error instanceof AutoRepairAccessError && error.stage === 'bug'
          ? '无法核实该 Bug 的权限、状态或内容，请打开原单核对。'
          : failure(error, '自动修复未完成，请打开 Bug 核对。')
        if (!token) this.deferred.set(item.taskId, { until: this.now() + FULL_SCAN_INTERVAL, reason: item.reason })
        if (mayHaveLaunched) break
      } finally {
        this.invalidateSessions()
      }
    }
  }

  private async readTasks(context: ListContext, full: boolean, current: Authorization) {
    const tasks = new Map<string, Task>()
    const cursors = new Set<string>()
    let after = ''
    let bytes = 0
    const bounded = () => ({ tasks, complete: false, warning: '扫描达到读取上限；未核对未读取的缺陷。' })
    for (let page = 0; page < (full ? PAGE_LIMIT : 1); page++) {
      context.check()
      const result = await context.readPage(after)
      if (!this.isCurrent(current)) return null
      bytes += Buffer.byteLength(JSON.stringify(result))
      if (tasks.size + result.items.length > ITEM_LIMIT || bytes > BYTE_LIMIT) return bounded()
      for (const task of result.items) if (!tasks.has(task.id)) tasks.set(task.id, task)
      if (result.nextCursor === null) return { tasks, complete: true, warning: '' }
      if (!full) return { tasks, complete: false, warning: '' }
      requireThat(!cursors.has(result.nextCursor) && result.nextCursor !== after, 'partial', '缺陷分页未推进，未更新队列。')
      cursors.add(result.nextCursor)
      after = result.nextCursor
    }
    return bounded()
  }

  private async evaluate(scope: string, projects: Option[], tasks: Task[], current: Authorization): Promise<AutoRepairItem[]> {
    const mappings = new Map<string, boolean>()
    const previous = new Map(this.result?.items.map(item => [item.taskId, item.discoveredAt]))
    const items: AutoRepairItem[] = []
    let queued = 0
    for (const [id, entry] of this.deferred) if (entry.until <= this.now()) this.deferred.delete(id)
    for (const task of tasks) {
      if (!this.isCurrent(current) || queued >= AUTO_REPAIR_QUEUE_LIMIT) break
      const discoveredAt = previous.get(task.id) ?? this.now()
      const launch = await this.deps.launchState(scope, task.id).catch(() => 'unknown' as const)
      if (launch !== 'none') {
        items.push(autoRepairItem(task, discoveredAt, { state: 'skipped', reason: launchReasons[launch] }))
        continue
      }
      const deferred = this.deferred.get(task.id)
      if (deferred) {
        items.push(autoRepairItem(task, discoveredAt, { state: 'skipped', reason: deferred.reason }))
        continue
      }
      let mapped = mappings.get(task.project.id)
      if (mapped === undefined) {
        mapped = (await this.mappedProject(scope, task.project, projects)) !== null
        mappings.set(task.project.id, mapped)
      }
      if (mapped) queued++
      items.push(mapped ? autoRepairItem(task, discoveredAt, { state: 'queued' })
        : autoRepairItem(task, discoveredAt, { state: 'skipped', reason: '项目未映射' }))
    }
    return limitAutoRepairQueue(items)
  }

  private async mappedProject(scope: string, source: Option, projects: Option[]): Promise<string | null> {
    const saved = await this.deps.store.get(projectMappingKey(scope, source.id)) as ProjectMapping | null
    const mapping = resolveProjectMapping(source, projects, saved ?? undefined)
    return mapping.kind === 'mapped' ? mapping.project.id : null
  }

  private async capacityProject(current?: Authorization, projects?: Option[]): Promise<string | null> {
    if (!current || current.config.projectId === 'all') return null
    const { projectId, projectName } = current.config
    const source = this.result?.sourceProject?.id === projectId ? this.result.sourceProject : { id: projectId, name: projectName }
    const mapped = await this.mappedProject(current.scope, source, projects ?? await this.deps.projects())
    requireThat(mapped, 'capacity', '所选 ONES 项目没有唯一可靠的 Orca 映射，无法核对 Agent 容量。')
    return mapped
  }

  private invalidateSessions(): void {
    this.sessionsCache = undefined
    this.sessionsFlight = undefined
  }

  /// 面板同一授权共享短快照；派发闸口永远重新读取，旧请求不覆盖新配置。
  private async readSessions(current?: Authorization): Promise<SessionView> {
    const cached = this.sessionsCache
    if (cached && cached.current === current && this.now() - cached.at < SESSION_CACHE_TTL) return cached.view
    const flight = this.sessionsFlight
    if (flight && flight.current === current) return flight.promise
    const promise = (async (): Promise<SessionView> => {
      try {
        const projectId = await this.capacityProject(current)
        const result = await this.deps.sessions()
        requireThat(!result.truncated, 'partial', 'Orca Agent 会话列表不完整。')
        return { sessions: await this.capacity.forProject(result.sessions, projectId), error: '' }
      } catch (error) {
        return { sessions: null, error: failure(error, '未能读取 Orca 会话；请确认 Orca 正在运行。') }
      }
    })().then(view => {
      if (this.sessionsFlight?.promise === promise) {
        this.sessionsFlight = undefined
        if (this.authorization === current) this.sessionsCache = { at: this.now(), current, view }
      }
      return view
    })
    this.sessionsFlight = { current, promise }
    return promise
  }
}

function failure(error: unknown, fallback: string): string {
  return error instanceof AppError ? error.message : fallback
}

function readAuthorization(value: unknown): Authorization | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const config = readAutoRepairConfig(raw.config)
  if (config && typeof raw.scope === 'string' && raw.scope && typeof raw.revoked === 'boolean' && (!raw.revoked || !config.enabled)) {
    return { config, scope: raw.scope, revoked: raw.revoked }
  }
}
