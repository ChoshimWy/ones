import { randomUUID } from 'node:crypto'
import { agentState } from './domain/auto-repair.ts'
import { AppError, requireThat } from './domain/model.ts'
import { orcaSessionKey, type LaunchReceipt, type SessionRow, type TerminalPane } from './adapters/orca-cli.ts'

type Store = { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
type Inventory = { sessions: SessionRow[]; truncated: boolean }
type Hold = { token: string; sessionId?: string; terminalHandle?: string }
const KEY = 'auto-repair.capacity.v1'
const WORKSPACE_LIMIT = 64
const WORKSPACE_LOOKUP_BATCH = 4

/// 只记本 Worker 尚未在宿主清单中看到的一次启动，不复制按 Bug 的执行账本。
/// 先占位再启动：重启、终端降级、CLI 回执丢失均不能把未知占用当成零。
export class AutoCapacity {
  constructor(private store: Store, private sessions: () => Promise<Inventory>,
    private liveTerminalPane: (handle: string) => Promise<TerminalPane | undefined>,
    private workspaceProject: (worktreeId: string) => Promise<string | null | undefined>) {}

  private async hold(): Promise<Hold | undefined> {
    const raw = await this.store.get(KEY)
    if (raw == null) return
    const { token, sessionId, terminalHandle } = raw as Partial<Record<keyof Hold, unknown>>
    requireThat(typeof token === 'string' && token.length > 0, 'storage', '自动派发占用记录异常，请先核实宿主会话。')
    return { token, ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
      ...(typeof terminalHandle === 'string' && terminalHandle ? { terminalHandle } : {}) }
  }

  async token(): Promise<string | undefined> {
    return (await this.hold())?.token
  }

  async acknowledge(token: string) {
    requireThat(token && token === await this.token(), 'stale', '待核对的启动已变化，请刷新。')
    await this.store.set(KEY, null)
  }

  /// 完整清单保留给启动核销；只有计数视图按项目过滤。
  async forProject(sessions: SessionRow[], projectId: string | null): Promise<SessionRow[]> {
    const rows = sessions.map(row => ({ ...row, state: agentState(row.state) }))
    if (projectId === null) return rows
    const active = rows.filter(row => row.state !== 'done')
    const workspaces = [...new Set(active.map(row => row.worktreeId))]
    requireThat(workspaces.length <= WORKSPACE_LIMIT, 'capacity', '活动工作区过多，无法核对所选项目的 Agent 容量。')
    const projects = new Map<string, string | null>()
    for (let offset = 0; offset < workspaces.length; offset += WORKSPACE_LOOKUP_BATCH) {
      await Promise.all(workspaces.slice(offset, offset + WORKSPACE_LOOKUP_BATCH).map(async id => {
        requireThat(id, 'capacity', 'Orca 会话缺少工作区，无法核对所选项目的 Agent 容量。')
        const project = await this.workspaceProject(id).catch(() => undefined)
        requireThat(project !== undefined, 'capacity', '未能核实活动工作区的 Orca 项目归属，暂不派发。')
        projects.set(id, project)
      }))
    }
    return active.filter(row => row.worktreeId && projects.get(row.worktreeId) === projectId)
  }

  async check(limit: number, projectId: string | null, own?: string) {
    const observed = own ? undefined : await this.hold()
    const pane = observed?.terminalHandle && !observed.sessionId
      ? await this.liveTerminalPane(observed.terminalHandle).catch(() => undefined)
      : undefined
    // 先定位终端，再用新清单同时确认身份和计算当前占用。
    const { sessions, truncated } = await this.sessions()
    requireThat(!truncated, 'partial', 'Orca Agent 会话列表不完整。')
    if (!own) {
      const hold = await this.hold()
      requireThat(observed?.token === hold?.token && observed?.sessionId === hold?.sessionId &&
        observed?.terminalHandle === hold?.terminalHandle, 'capacity', '待核对的自动派发占用已变化。')
      if (hold) {
        const { sessionId, terminalHandle } = hold
        const matched = sessionId && !terminalHandle
          ? sessions.some(row => row.orcaSessionId && orcaSessionKey(row.orcaSessionId) === orcaSessionKey(sessionId))
          : this.terminalConfirmed(sessions, pane)
        requireThat(matched, 'capacity', '上次启动尚未在 Orca 会话清单中确认，已停止继续派发。')
        await this.store.set(KEY, null)
      }
    }
    const scoped = await this.forProject(sessions, projectId)
    if (own) requireThat((await this.hold())?.token === own, 'capacity', '自动派发预留容量已变化。')
    if (scoped.filter(row => row.state === 'working').length >= limit) {
      throw new AppError('capacity', projectId === null ? 'Orca 正在执行的 Agent 已满，等待下次检查。' : '所选 Orca 项目正在执行的 Agent 已满，等待下次检查。')
    }
  }

  private terminalConfirmed(sessions: SessionRow[], pane?: TerminalPane): boolean {
    if (!pane) return false
    const matches = sessions.filter(row => row.terminalPane?.worktreeId === pane.worktreeId && row.terminalPane?.paneKey === pane.paneKey)
    return matches.length === 1 && !!matches[0]?.orcaSessionId
  }

  async reserve() {
    const token = randomUUID()
    await this.store.set(KEY, { token })
    return token
  }

  async record(token: string, receipt: LaunchReceipt) {
    if (receipt.state === 'sent' && receipt.sessionId) {
      await this.store.set(KEY, { token, sessionId: receipt.sessionId })
      return true
    }
    if (receipt.state === 'terminal' && receipt.terminalAccepted && receipt.handle) {
      await this.store.set(KEY, { token, terminalHandle: receipt.handle })
      return true
    }
    return false
  }
}
