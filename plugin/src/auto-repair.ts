import {
  AUTO_REPAIR_QUEUE_LIMIT,
  agentState,
  autoRepairItem,
  autoRepairPauseReason,
  configureInput,
  inAutoRepairScope,
  limitAutoRepairQueue,
  readAutoRepairConfig,
  sessionCounts,
  type AgentSessionState,
  type AutoRepairConfig,
  type AutoRepairConfigureInput,
  type AutoRepairItem,
  type AutoRepairStatus
} from './domain/auto-repair.ts'
import { projectMappingKey, resolveProjectMapping } from './domain/project-mapping.ts'
import { AppError, requireThat, type Option, type Task, type TaskPage } from './domain/model.ts'
import type { InstalledAgents } from './adapters/orca-cli.ts'

export const AUTO_REPAIR_CONFIG_KEY = 'auto-repair.authorization.v1'
const FULL_SCAN_INTERVAL = 10 * 60 * 1000
const SESSION_CACHE_TTL = 10_000
const PAGE_LIMIT = 100
const ITEM_LIMIT = 5000
const BYTE_LIMIT = 8 * 1024 * 1024

type ScopeContext = { scope: string; check(): void }
type ListContext = ScopeContext & { readPage(after: string): Promise<TaskPage> }
export type PreviewLaunchState = 'none' | 'recorded' | 'failed' | 'unknown'
type Sessions = { state: AgentSessionState }[]

export type AutoRepairDependencies = {
  listContext(team: string, scope: string): Promise<ListContext>
  scopeContext(team: string, signal?: AbortSignal): Promise<ScopeContext>
  launchState(scope: string, taskId: string): Promise<PreviewLaunchState>
  projects(): Promise<Option[]>
  installedAgents(): Promise<InstalledAgents>
  sessions(): Promise<{ sessions: Sessions; truncated: boolean }>
  store: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
  now?: () => number
  onStatus?(status: AutoRepairStatus): void
}

type Authorization = { config: AutoRepairConfig; scope: string; revoked: boolean }
type ScanResult = {
  tasks: Map<string, Task>
  items: AutoRepairItem[]
  lastScanAt: number
  lastFullScanAt: number | null
  incomplete: boolean
}

const launchReasons = {
  recorded: '已有执行记录',
  failed: '上次执行失败，请手动确认重试',
  unknown: '启动结果待核对'
} satisfies Record<Exclude<PreviewLaunchState, 'none'>, string>

/// 只持久化账号授权与设置，不持久化预览 Bug。重启、改配置或权限撤销时不复用旧队列。
export class AutoRepair {
  private authorization?: Authorization
  private result?: ScanResult
  private lastFullAttemptAt?: number
  private timer?: ReturnType<typeof setInterval>
  private activeScan?: Promise<void>
  private loading?: Promise<void>
  private changes: Promise<unknown> = Promise.resolve()
  private closed = false
  private lastError = ''
  private scanFailed = false
  private projectsAvailable = true
  private sessionsError = ''
  private sessionsCache?: { at: number; sessions: Sessions }
  private sessionsFlight?: Promise<Sessions | null>

  constructor(private deps: AutoRepairDependencies) {}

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
      if (config.agentId !== null && (!owned || current.config.agentId !== config.agentId)) {
        const { agents } = await this.deps.installedAgents().catch(() => {
          throw new AppError('cli', '无法核实本机 Orca Agent 清单，未保存新的指定 Agent。')
        })
        context.check()
        requireThat(agents.some(agent => agent.id === config.agentId), 'input', '所选 Agent 已不可用，请重新选择。')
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
    if (this.isCurrent(next) && config.enabled) return this.tick(config.team)
    return this.status(config.team)
  }

  async pause(reason?: string, team?: string): Promise<AutoRepairStatus> {
    await this.load()
    await this.change(async () => {
      const current = this.authorization
      requireThat(current, 'stale', '还没有自动修复配置。')
      requireThat(!team || team === current.config.team, 'input', '预览配置属于另一个团队。')
      const paused = typeof reason === 'string' ? reason.trim().slice(0, 200) : ''
      const next = { ...current, config: { ...current.config, enabled: false, pausedReason: paused || '已暂停', updatedAt: this.now() } }
      await this.deps.store.set(AUTO_REPAIR_CONFIG_KEY, next)
      this.authorization = next
      this.schedule()
    })
    const status = await this.status(team)
    this.emit(status)
    return status
  }

  async resume(team?: string): Promise<AutoRepairStatus> {
    await this.load()
    const current = this.authorization
    requireThat(current && !current.revoked, 'stale', '请在「我的 Bug」重新启用预览。')
    requireThat(!team || team === current.config.team, 'input', '预览配置属于另一个团队。')
    const access = await this.checkAccess(current)
    requireThat(access, 'stale', '登录身份或权限已变化，请在「我的 Bug」重新启用。')
    const next = await this.change(async () => {
      requireThat(this.isCurrent(current), 'stale', '预览配置已变化，请刷新。')
      access.check()
      const resumed = { ...current, config: { ...current.config, enabled: true, pausedReason: '', updatedAt: this.now() } }
      await this.deps.store.set(AUTO_REPAIR_CONFIG_KEY, resumed)
      this.authorization = resumed
      this.clearResult()
      this.schedule()
      return resumed
    })
    await this.activeScan
    if (this.isCurrent(next)) return this.tick(current.config.team)
    return this.status(current.config.team)
  }

  async syncAccount(): Promise<void> {
    await this.load()
    const current = this.authorization
    if (current && !current.revoked && !await this.checkAccess(current)) this.refreshStatusBar()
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
      const reason = autoRepairPauseReason(error)
      if (reason) {
        await this.revoke(reason, current)
        return
      }
      this.scanFailed = true
      this.lastError = failure(error, '自动检查失败，未更新队列。')
    })
    this.activeScan = scan
    try { await scan } finally { this.activeScan = undefined }
    const status = await this.status(team ?? current.config.team)
    this.emit(status)
    return status
  }

  async status(team?: string): Promise<AutoRepairStatus> {
    await this.load()
    const current = this.authorization
    const teamMismatch = !!team && !!current && team !== current.config.team
    const sessions = await this.readSessions()
    // 最后核对账号，避免慢速会话查询期间切换账户后仍返回之前的 Bug。
    const access = !!team && !!current && !teamMismatch && await this.checkAccess(current)
    let visible = !!access && this.isCurrent(current)
    if (access && visible) {
      try { access.check() } catch { visible = false }
    }
    const snapshot = visible ? this.result : undefined
    const latest = this.authorization
    const config = !team ? latest?.config ?? null : visible && latest === current ? current?.config ?? null : null
    const items = snapshot?.items ?? []
    const counts = sessionCounts(sessions ?? [])
    return {
      mode: 'preview',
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
      reapprovalRequired: !!latest?.revoked && (!team || team === latest.config.team),
      items,
      lastScanAt: snapshot?.lastScanAt ?? null,
      lastFullScanAt: snapshot?.lastFullScanAt ?? null,
      lastError: latest?.revoked && (!team || team === latest.config.team)
        ? [latest.config.pausedReason, this.lastError].filter(Boolean).join(' ') : this.lastError || this.sessionsError,
      cliAvailable: this.projectsAvailable && sessions !== null,
      teamMismatch
    }
  }

  private emit(status: AutoRepairStatus): void {
    this.deps.onStatus?.(status)
  }

  private refreshStatusBar(): void {
    void this.status().then(status => this.emit(status)).catch(() => {})
  }

  private isCurrent(current: Authorization | undefined): boolean {
    return !this.closed && this.authorization === current
  }

  private clearResult(): void {
    this.result = undefined
    this.lastFullAttemptAt = undefined
    this.lastError = ''
    this.scanFailed = false
  }

  private async checkAccess(current: Authorization): Promise<ScopeContext | null> {
    if (!this.isCurrent(current) || current.revoked) return null
    try {
      const context = await this.deps.scopeContext(current.config.team)
      context.check()
      requireThat(context.scope === current.scope, 'identity', '当前 ONES 账号已变化。')
      return this.isCurrent(current) ? context : null
    } catch (error) {
      const reason = autoRepairPauseReason(error)
      if (reason) await this.revoke(reason, current)
      return null
    }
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
        this.lastError = '预览已在当前会话暂停，但无法保存暂停状态。'
      })
    })
  }

  private async scan(current: Authorization): Promise<void> {
    const { config, scope } = current
    // 在任何 ONES 列表请求前核对当前账号；已授权账号才允许读取缺陷。
    const access = await this.deps.scopeContext(config.team)
    if (!this.isCurrent(current)) return
    access.check()
    requireThat(access.scope === scope, 'identity', '当前 ONES 账号已变化。')
    const context = await this.deps.listContext(config.team, scope)
    requireThat(context.scope === scope, 'identity', '当前 ONES 账号已变化。')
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
    const items = await this.evaluate(scope, projects, retained, current)
    if (!this.isCurrent(current)) return
    context.check()
    const now = this.now()
    this.result = {
      tasks: new Map(retained.map(task => [task.id, task])),
      items,
      lastScanAt: now,
      lastFullScanAt: reconciled ? now : this.result?.lastFullScanAt ?? null,
      incomplete: saturated || (!reconciled && (full || this.result?.incomplete !== false))
    }
    if (full) this.lastFullAttemptAt = now
    this.scanFailed = false
    this.lastError = page.warning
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
    for (const task of tasks) {
      if (!this.isCurrent(current) || queued >= AUTO_REPAIR_QUEUE_LIMIT) break
      const discoveredAt = previous.get(task.id) ?? this.now()
      const launch = await this.deps.launchState(scope, task.id).catch(() => 'unknown' as const)
      if (launch !== 'none') {
        items.push(autoRepairItem(task, discoveredAt, { state: 'skipped', reason: launchReasons[launch] }))
        continue
      }
      let mapped = mappings.get(task.project.id)
      if (mapped === undefined) {
        const raw = await this.deps.store.get(projectMappingKey(scope, task.project.id))
        const value = raw as { sourceProjectId?: unknown; targetProjectId?: unknown } | null | undefined
        const saved = value?.sourceProjectId === task.project.id && typeof value.targetProjectId === 'string'
          ? { sourceProjectId: task.project.id, targetProjectId: value.targetProjectId }
          : undefined
        mapped = resolveProjectMapping(task.project, projects, saved).kind === 'mapped'
        mappings.set(task.project.id, mapped)
      }
      if (mapped) queued++
      items.push(mapped ? autoRepairItem(task, discoveredAt, { state: 'queued' })
        : autoRepairItem(task, discoveredAt, { state: 'skipped', reason: '项目未映射' }))
    }
    return limitAutoRepairQueue(items)
  }

  private async readSessions(): Promise<Sessions | null> {
    if (this.sessionsCache && this.now() - this.sessionsCache.at < SESSION_CACHE_TTL) return this.sessionsCache.sessions
    this.sessionsFlight ??= (async () => {
      try {
        const result = await this.deps.sessions()
        requireThat(!result.truncated, 'partial', 'Orca Agent 会话列表不完整。')
        const sessions = result.sessions.map(session => ({ state: agentState(session.state) }))
        this.sessionsError = ''
        this.sessionsCache = { at: this.now(), sessions }
        return sessions
      } catch (error) {
        this.sessionsError = failure(error, '未能读取 Orca 会话；请确认 Orca 正在运行。')
        return null
      }
    })().finally(() => { this.sessionsFlight = undefined })
    return this.sessionsFlight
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
