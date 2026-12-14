import { AppError, id, requireThat, text, type Option, type Task } from './model.ts'

/// 自动修复只处理明确可接管的缺陷状态；其它状态可能有人正在处理。
export const AUTO_REPAIR_STATUSES = ['待处理', '重新打开'] as const
export const AUTO_REPAIR_QUEUE_LIMIT = 100
export const AUTO_REPAIR_CONCURRENCY_MAX = AUTO_REPAIR_QUEUE_LIMIT
export const AUTO_REPAIR_INTERVAL_MIN = 30
export const AUTO_REPAIR_INTERVAL_MAX = 300

export type AutoRepairMode = 'preview' | 'execute'
export type AgentSessionState = 'working' | 'blocked' | 'waiting' | 'done'
export type AutoRepairItemState = 'queued' | 'skipped' | 'dispatched'

export type AutoRepairConfig = {
  schema: 1
  enabled: boolean
  team: string
  projectId: string
  projectName: string
  concurrency: number
  intervalSeconds: number
  agentId: string | null
  statuses: string[]
  mode: AutoRepairMode
  pausedReason: string
  updatedAt: number
}

export type AutoRepairConfigureInput = {
  mode?: AutoRepairMode
  team: string
  projectId: string
  projectName: string
  concurrency: number
  intervalSeconds: number
  agentId: string | null
  enabled: boolean
}

export type AutoRepairItem = {
  taskId: string
  number: number
  name: string
  projectId: string
  projectName: string
  status: string
  state: AutoRepairItemState
  reason: string
  discoveredAt: number
}

export type AutoRepairStatus = {
  mode: AutoRepairMode
  config: AutoRepairConfig | null
  running: boolean
  working: number
  blocked: number
  waiting: number
  sessionsKnown: boolean
  atCapacity: boolean
  queued: number
  skipped: number
  matched: number
  coverage: 'unchecked' | 'reconciled' | 'incomplete' | 'stale'
  pauseUnsaved?: boolean
  capacityHold?: string
  accessWait?: 'login' | 'retry'
  canPause?: boolean
  reapprovalRequired: boolean
  items: AutoRepairItem[]
  lastScanAt: number | null
  lastFullScanAt: number | null
  lastError: string
  cliAvailable: boolean
  teamMismatch: boolean
}

const integer = (value: unknown, min: number, max: number): number => {
  requireThat(typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max, 'input', '自动修复参数超出允许范围。')
  return value
}

const state = (value: unknown): AgentSessionState => {
  requireThat(value === 'working' || value === 'blocked' || value === 'waiting' || value === 'done', 'schema', 'Orca Agent 会话状态未知。')
  return value
}
export const agentState = state

const defaultAgentId = (value: unknown): string | null => {
  if (value === null) return null
  requireThat(typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value), 'input', '请选择本机 Orca 可用的 Agent。')
  return value
}

/// 配置属于持久数据；读取时校验失败返回 null，不沿用损坏配置。
export function readAutoRepairConfig(value: unknown): AutoRepairConfig | null {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
    const raw = value as Record<string, unknown>
    requireThat(raw.schema === 1 && (raw.mode === 'preview' || raw.mode === 'execute'), 'schema', '自动修复配置版本不匹配。')
    requireThat(typeof raw.enabled === 'boolean', 'schema', '自动修复启用状态无效。')
    requireThat(typeof raw.pausedReason === 'string' && raw.pausedReason.length <= 500, 'schema', '自动修复暂停原因无效。')
    const config: AutoRepairConfig = {
      schema: 1,
      enabled: raw.enabled,
      team: id(raw.team),
      projectId: raw.projectId === 'all' ? 'all' : id(raw.projectId),
      projectName: raw.projectName === '' ? '' : text(raw.projectName, 500),
      concurrency: integer(raw.concurrency, 1, AUTO_REPAIR_CONCURRENCY_MAX),
      intervalSeconds: integer(raw.intervalSeconds, AUTO_REPAIR_INTERVAL_MIN, AUTO_REPAIR_INTERVAL_MAX),
      // Existing v1 settings had no Agent preference: continue following Orca.
      agentId: defaultAgentId(raw.mode === 'preview' && raw.agentId === undefined ? null : raw.agentId),
      statuses: [...AUTO_REPAIR_STATUSES],
      mode: raw.mode,
      pausedReason: raw.pausedReason,
      updatedAt: integer(raw.updatedAt, 0, Number.MAX_SAFE_INTEGER)
    }
    requireThat(config.projectId === 'all' || config.projectName.length > 0, 'schema', '自动修复项目名称缺失。')
    return config
  } catch {
    return null
  }
}

/// 用户输入必须完整合法；不猜测并发或间隔。
export function configureInput(input: AutoRepairConfigureInput, now: number): AutoRepairConfig {
  requireThat(input.mode === undefined || input.mode === 'preview' || input.mode === 'execute', 'input', '自动修复模式无效。')
  requireThat(typeof input.enabled === 'boolean', 'input', '自动修复启用状态无效。')
  const projectId = input.projectId === 'all' ? 'all' : id(input.projectId)
  const projectName = projectId === 'all' ? '' : text(input.projectName, 500)
  return {
    schema: 1,
    enabled: input.enabled === true,
    team: id(input.team),
    projectId,
    projectName,
    concurrency: integer(input.concurrency, 1, AUTO_REPAIR_CONCURRENCY_MAX),
    intervalSeconds: integer(input.intervalSeconds, AUTO_REPAIR_INTERVAL_MIN, AUTO_REPAIR_INTERVAL_MAX),
    agentId: defaultAgentId(input.agentId),
    statuses: [...AUTO_REPAIR_STATUSES],
    mode: input.mode ?? 'preview',
    pausedReason: '',
    updatedAt: now
  }
}

/// 只有选中项目和默认状态范围内的缺陷才进入预览队列；
/// 过滤掉的项目不属于“跳过”，不占用队列表格。
export function inAutoRepairScope(task: Task, config: AutoRepairConfig): boolean {
  if (config.projectId !== 'all' && task.project.id !== config.projectId) return false
  return config.statuses.includes(task.status.name)
}

export function autoRepairItem(
  task: Task,
  discoveredAt: number,
  outcome: { state: AutoRepairItemState; reason?: string }
): AutoRepairItem {
  return {
    taskId: task.id,
    number: task.number,
    name: task.name,
    projectId: task.project.id,
    projectName: task.project.name,
    status: task.status.name,
    state: outcome.state,
    reason: outcome.reason ?? '',
    discoveredAt
  }
}

export function sortAutoRepairItems(items: AutoRepairItem[]): AutoRepairItem[] {
  return [...items].sort((a, b) => a.number - b.number || a.taskId.localeCompare(b.taskId))
}

/// 队列上限内优先保留可派发条目，避免跳过项挤掉真实待修复单。
export function limitAutoRepairQueue(items: AutoRepairItem[], limit = AUTO_REPAIR_QUEUE_LIMIT): AutoRepairItem[] {
  const sorted = sortAutoRepairItems(items)
  const queued = sorted.filter(item => item.state === 'queued')
  const skipped = sorted.filter(item => item.state === 'skipped')
  return [...queued.slice(0, limit), ...skipped.slice(0, Math.max(0, limit - Math.min(queued.length, limit)))]
}

export function sessionCounts(sessions: readonly { state: AgentSessionState }[]) {
  return {
    working: sessions.filter(session => session.state === 'working').length,
    blocked: sessions.filter(session => session.state === 'blocked').length,
    waiting: sessions.filter(session => session.state === 'waiting').length
  }
}

/// 只有账号、团队与列表入口的错误能证明队列授权失效，单个 Bug 的错误不能。
export type AutoRepairAccessStage = 'scope' | 'identity' | 'team-list' | 'lease' | 'bug'

/// 关联失败阶段与内部错误码；不携带原始响应、账号或 Bug 内容。
export class AutoRepairAccessError extends AppError {
  constructor(readonly stage: AutoRepairAccessStage, code: string) {
    const revoked = ((stage === 'scope' || stage === 'identity') && code === 'identity') ||
      ((stage === 'identity' || stage === 'team-list') && code === 'forbidden')
    super(code, revoked ? (code === 'forbidden' ? 'ONES 已拒绝团队读取；请核对权限后重新启用。' : 'ONES 账号已变化或不再能访问原团队，需重新启用。')
      : stage === 'scope' && (code === 'auth' || code === 'auto_login')
        ? '等待 ONES 登录，未派单。登录后将重新核对原账号与团队。'
        : '本轮未能完成 ONES 核对，未继续派单；下次检查将重新读取。')
    this.revoked = revoked
  }

  readonly revoked: boolean

  get wait(): 'login' | 'retry' {
    return this.stage === 'scope' && (this.code === 'auth' || this.code === 'auto_login') ? 'login' : 'retry'
  }
}

/// 面板与 Worker 共用的项目选项；不去重、不猜测名称。
export type AutoRepairProject = Option
