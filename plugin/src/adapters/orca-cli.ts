import { execFile } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { AppError, record, requireThat, text, type Option } from '../domain/model.ts'
import type { AgentSessionState } from '../domain/auto-repair.ts'

export type SessionObservation = { state: 'running' | 'stopped' | 'unknown'; reason: string }
export type TerminalPane = { worktreeId: string; paneKey: string }
export type SessionRow = { orcaSessionId?: string; state: AgentSessionState; worktreeId?: string; terminalPane?: TerminalPane; title?: string }
export type LocalTarget = { projectId: string; name: string; path: string; selector: string }
export type AgentChoice = { id: string; name: string; preferred: boolean }
export type InstalledAgents = { agents: AgentChoice[]; note?: string }
// Only ids whose launch and receipt behaviour was verified before `agent installed`
// existed; a newer host replaces this whole list with the host's own inventory.
export const LEGACY_AGENTS: AgentChoice[] = [{ id: 'codex', name: 'Codex', preferred: true }, { id: 'claude', name: 'Claude Code', preferred: false }]
// An agent id becomes one argv element, so it never carries shell or flag syntax.
const agentFlag = (value: unknown) => {
  const agentId = text(value, 100)
  requireThat(/^[A-Za-z0-9_-]+$/.test(agentId), 'partial', 'Orca 返回的 Agent 标识格式无效。')
  return agentId
}
// Orca 列表与回执可能分别使用裸 ID 和带命名空间的 ID。
export const orcaSessionKey = (id: string) => id.replace(/^orca_session_id:/, '')
const terminalHandle = (value: unknown): value is string => typeof value === 'string' && /^term_[A-Za-z0-9_-]{1,200}$/.test(value)
const panePart = (value: unknown): value is string => typeof value === 'string' && /^[^:\s]{1,500}$/.test(value)
const terminalPane = (worktreeId: unknown, paneKey: unknown): TerminalPane | undefined => {
  if (typeof worktreeId !== 'string' || !worktreeId.trim() || worktreeId.length > 6000 || typeof paneKey !== 'string') return
  const parts = paneKey.split(':')
  if (parts.length === 2 && parts.every(panePart)) return { worktreeId, paneKey }
}
export type CliRunner = (args: string[], cwd?: string) => Promise<Record<string, unknown>>
// Pinned to the executable verified on this installation; never search PATH or invoke a shell.
export const ORCA_CLI = process.platform === 'win32'
  ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
  : '/Applications/Orca.app/Contents/Resources/bin/orca'
export const runCli: CliRunner = (args, cwd) => new Promise((resolve, reject) => {
  // Orca deliberately gives workers a minimal environment. Its standalone CLI
  // still needs the Windows profile paths to find this host's running runtime.
  const env = process.platform === 'win32' ? { ...process.env,
    APPDATA: process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'),
    LOCALAPPDATA: process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'),
    USERPROFILE: process.env.USERPROFILE ?? homedir(),
    SystemRoot: process.env.SystemRoot ?? 'C:\\Windows'
  } : process.env
  execFile(ORCA_CLI, [...args, '--json'], { cwd, env, windowsHide: true, timeout: 90000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
    try {
      requireThat((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT', 'cli-unavailable', '未找到已配置的 Orca CLI；请安装匹配版本，未启动会话。')
      // Do not reflect stderr/argv: they may contain Bug text.
      const envelope = record(JSON.parse(stdout))
      const failure = record(envelope.error ?? {}).code
      const code = typeof failure === 'string' && /^[a-z_]{1,64}$/.test(failure) ? `（${failure}）` : ''
      requireThat(!error && envelope.ok === true, 'cli', `Orca CLI 未完成操作${code}；若已开始启动，请先核实会话，勿重新发送。`)
      resolve(record(envelope.result))
    } catch (failure) {
      reject(failure instanceof AppError ? failure : new AppError('cli', 'Orca CLI 返回不可用；若已开始启动，请到项目核实，勿重复发送。'))
    }
  })
})
export class OrcaCli {
  constructor(private run: CliRunner = runCli) {}
  /// 后台读写全部固定本机环境，避免继承 Orca 配对环境而与本机会话计数不一致。
  locally(): OrcaCli {
    return new OrcaCli((args, cwd) => {
      // 只检查命令及选项位置，不能让正文充当选项。
      const options = args.slice(2)
      const boundLocally = (args[0] === 'agent' && args[1] === 'list' && options[0] === '--environment' && options[1] === 'local') ||
        (args[0] === 'terminal' && args[1] === 'show' && options[0] === '--terminal' && options[2] === '--environment' && options[3] === 'local')
      return this.run(boundLocally ? args : [...args, '--environment', 'local'], cwd)
    })
  }
  /// 本机全部 Agent 会话的只读快照；只信任完整清单，不猜测被截断的行。
  async sessions(): Promise<{ sessions: SessionRow[]; truncated: boolean }> {
    const result = await this.run(['agent', 'list', '--environment', 'local'])
    requireThat(result.truncated === false, 'partial', 'Orca Agent 会话列表不完整。')
    requireThat(Array.isArray(result.agents), 'schema', 'Orca Agent 会话列表缺失。')
    const seen = new Set<string>()
    const seenPanes = new Set<string>()
    const sessions = (result.agents as unknown[]).map(value => {
      const row = record(value)
      requireThat(row.hostId === undefined || row.hostId === 'local', 'schema', 'Orca Agent 会话不属于本机。')
      const pane = row.kind === 'terminal' && row.hostId === 'local' ? terminalPane(row.worktreeId, row.paneKey) : undefined
      // 终端在首次上报前没有 Orca 会话 ID，但仍保留 Orca 报告的执行状态。
      const orcaSessionId = row.orcaSessionId == null && pane ? undefined : text(row.orcaSessionId, 1000)
      if (orcaSessionId !== undefined) {
        const key = orcaSessionKey(orcaSessionId)
        requireThat(key.trim(), 'schema', 'Orca Agent 会话标识格式无效。')
        requireThat(!seen.has(key), 'partial', 'Orca Agent 会话存在重复标识。')
        seen.add(key)
      }
      if (pane) {
        const key = JSON.stringify([pane.worktreeId, pane.paneKey])
        requireThat(!seenPanes.has(key), 'partial', 'Orca Agent 会话存在重复终端窗格。')
        seenPanes.add(key)
      }
      const rawState = row.state
      requireThat(rawState === 'working' || rawState === 'blocked' || rawState === 'waiting' || rawState === 'done', 'schema', 'Orca Agent 会话状态未知。')
      const state = rawState as AgentSessionState
      return {
        state,
        ...(typeof row.worktreeId === 'string' && row.worktreeId.trim() ? { worktreeId: row.worktreeId } : {}),
        ...(orcaSessionId ? { orcaSessionId } : {}),
        ...(pane ? { terminalPane: pane } : {}),
        ...(typeof row.title === 'string' && row.title ? { title: row.title.slice(0, 200) } : {})
      }
    })
    return { sessions, truncated: false }
  }
  /// 只用宿主给出的原句柄定位仍连接的本机终端，不用标题或 Agent 名猜测。
  async liveTerminalPane(handle: string): Promise<TerminalPane | undefined> {
    if (!terminalHandle(handle)) return
    const result = await this.run(['terminal', 'show', '--terminal', handle, '--environment', 'local'])
    const row = record(result.terminal)
    if (row.handle !== handle || row.executionHostId !== 'local' || row.connected !== true || row.orphaned !== false ||
      !panePart(row.tabId) || !panePart(row.leafId)) return
    return terminalPane(row.worktreeId, `${row.tabId}:${row.leafId}`)
  }
  async sessionStatus(_receipt: LaunchReceipt): Promise<SessionObservation> {
    // Installed CLI exposes chat rename, not a session-ID-bound execution query.
    // worktree ps / terminal absence is not proof a structured Agent stopped.
    return { state: 'unknown', reason: '此版本 Orca 未提供按会话 ID 核实停止状态的接口；关闭窗口或查不到会话不代表 Agent 已停止。' }
  }
  async projects(): Promise<Option[]> {
    const result = await this.run(['project', 'list'])
    requireThat(Array.isArray(result.projects) && !result.truncated, 'partial', 'Orca 项目列表不完整。')
    return result.projects.map(value => {
      const p = record(value)
      return { id: text(p.id, 1000), name: text(p.displayName, 500) }
    })
  }
  /// Agent 候选只取本机 Orca 实际可启动的清单；不猜测清单内容。
  async installedAgents(target?: LocalTarget, allowLegacy = true): Promise<InstalledAgents> {
    let result: Record<string, unknown>
    try {
      result = target
        ? await this.run(['agent', 'installed', '--worktree', target.selector], target.path)
        : await this.run(['agent', 'installed'])
    } catch (error) {
      // A host predating `agent installed` keeps the pair already verified on this
      // installation. A malformed answer is not "older host" and must not be replaced
      // by a guessed inventory, so only a missing/unusable CLI falls back.
      const code = error instanceof AppError ? error.code : 'cli'
      if (!allowLegacy || !target || (code !== 'cli' && code !== 'cli-unavailable')) throw error
      return { agents: LEGACY_AGENTS, note: '未能读取本机 Orca 的 Agent 清单，已回退到先前已验证的 Codex / Claude Code。' }
    }
    requireThat(Array.isArray(result.agents) && result.truncated !== true, 'partial', 'Orca 的 Agent 清单不完整。')
    const seen = new Set<string>()
    const agents = (result.agents as unknown[]).map(value => {
      const row = record(value), agentId = agentFlag(row.id)
      requireThat(!seen.has(agentId), 'partial', 'Orca 的 Agent 清单存在重复标识。')
      seen.add(agentId)
      return { id: agentId, name: text(row.name, 200), preferred: row.default === true }
    })
    requireThat(agents.filter(a => a.preferred).length <= 1, 'partial', 'Orca 报告了多个默认 Agent。')
    // An explicit empty inventory is authoritative: nothing is launchable here.
    return { agents, ...(agents.length ? {} : { note: '本机 Orca 报告没有可启动的 Agent；请先在 Orca 中安装并在设置里启用。' }) }
  }
  async projectForWorkspace(workspaceId: string): Promise<Option | null> {
    // Host workspace.list supplies an identity selector or an exact legacy/folder id.
    const selector = workspaceId.startsWith('identity:') ? workspaceId : `id:${workspaceId}`
    const shown = await this.run(['worktree', 'show', '--worktree', selector])
    const workspace = record(shown.worktree)
    if (typeof workspace.projectId !== 'string') return null
    return (await this.projects()).find(p => p.id === workspace.projectId) ?? null
  }
  /// 按 Agent 清单给出的工作区 ID 核实容量归属：无项目与查询失败不是同一结果。
  async capacityProjectForWorkspace(worktreeId: string): Promise<string | null> {
    const id = text(worktreeId, 6000)
    const shown = await this.run(['worktree', 'show', '--worktree', `id:${id}`])
    const workspace = record(shown.worktree)
    requireThat(workspace.id === id && workspace.hostId === 'local', 'schema', 'Orca 未返回对应的本机工作区。')
    return workspace.projectId == null ? null : text(workspace.projectId, 1000)
  }
  async projectForTerminals(ids: string[]): Promise<Option | null> {
    if (!ids.length) return null
    // No --worktree means inventory, not the caller cwd. Discard output previews immediately.
    const result = await this.run(['terminal', 'list', '--limit', '10000'])
    if (!Array.isArray(result.terminals) || result.truncated !== false) return null
    const rows = result.terminals.map(record).filter(t => ids.includes(String(t.handle)))
    if (rows.length !== ids.length || new Set(rows.map(t => t.handle)).size !== ids.length) return null
    if (rows.some(t => t.executionHostId !== 'local' || typeof t.worktreeId !== 'string')) return null
    const owners = new Set(rows.map(t => String(t.worktreeId)))
    return owners.size === 1 ? this.projectForWorkspace([...owners][0]!) : null
  }
  async target(project: Option): Promise<LocalTarget> {
    const result = await this.run(['project', 'setups', '--project', project.id, '--host', 'local'])
    requireThat(Array.isArray(result.setups) && !result.truncated, 'partial', 'Orca 项目目录信息不完整。')
    const candidates = result.setups.map(record).filter(s => s.projectId === project.id && s.hostId === 'local' && s.setupState === 'ready')
    requireThat(candidates.length === 1, 'target', '该项目没有唯一就绪的本地目录；请先在 Orca 中配置项目。')
    const setup = candidates[0]!, path = text(setup.path, 4096), repoId = text(setup.repoId, 1000)
    requireThat(isAbsolute(path), 'target', '项目目录必须是绝对路径。')
    if (setup.kind === 'folder') {
      // Native folder selectors are accepted by agent launch; no folder is created here.
      return { projectId: project.id, name: project.name, path, selector: `folder:${repoId}` }
    }
    requireThat(setup.kind === 'git', 'target', '暂不支持此项目类型。')
    const listing = await this.run(['worktree', 'list', '--repo', `id:${repoId}`, '--limit', '10000'])
    requireThat(Array.isArray(listing.worktrees) && listing.truncated === false, 'partial', '已有工作区列表不完整。')
    const workspaces = listing.worktrees.map(record).filter(w => w.projectId === project.id && w.repoId === repoId && w.hostId === 'local' && w.path === path && w.isMainWorktree === true && w.isArchived !== true)
    requireThat(workspaces.length === 1, 'target', '未找到唯一的已有项目主目录；不会创建工作区或选择其它任务分支。')
    return { projectId: project.id, name: project.name, path, selector: `id:${text(workspaces[0]!.id, 6000)}` }
  }
  /// 手动打开会话时聚焦；后台派发不抢占用户当前焦点。
  launch(target: LocalTarget, agent: string, prompt: string, focus = true): Promise<Record<string, unknown>> {
    // The agent id is validated, never guessed; omitting --surface makes Orca apply
    // this user's own Chat | CLI choice, and the receipt reports the real surface.
    requireThat(/^[A-Za-z0-9_-]{1,100}$/.test(agent), 'input', '请选择本机 Orca 可启动的 Agent。')
    return this.run(['agent', 'launch', '--agent', agent, '--worktree', target.selector, '--prompt', prompt, ...(focus ? ['--focus'] : [])], target.path)
  }
}
export type LaunchReceipt = { state: 'sent' | 'unknown' | 'terminal'; sessionId?: string; handle?: string; surface?: 'chat' | 'terminal'; launchReason?: string; terminalAccepted?: true }
export function launchReceipt(result: Record<string, unknown>): LaunchReceipt {
  // agent launch returns AgentLaunchResult directly (worktree create nests it in launch).
  const launch = result.launch ? record(result.launch) : result
  const outcome = record(launch.outcome)
  const handle = typeof outcome.handle === 'string' ? outcome.handle : undefined
  // The host always reports why it chose this surface; keep the machine enum only.
  const mode = record(launch.receipt ?? {})
  const launchReason = typeof mode.reason === 'string' && /^[a-z_]{1,64}$/.test(mode.reason) ? mode.reason : undefined
  const reason = launchReason ? { launchReason } : {}
  const prompt = launch.prompt ? record(launch.prompt) : {}
  if (outcome.kind === 'terminal') {
    // 已交给新终端不是会话已确认；只允许这种回执后续按句柄核实容量。
    const terminalAccepted = terminalHandle(handle) && mode.mode === 'terminal' && launchReason && launchReason !== 'reused_terminal' &&
      prompt.delivery === 'submit' && prompt.outcome === 'handed-to-terminal' && !launch.warning && !launch.setupTrustMismatch
    return { state: 'terminal', surface: 'terminal', ...(handle ? { handle } : {}), ...reason, ...(terminalAccepted ? { terminalAccepted: true } : {}) }
  }
  requireThat(outcome.kind === 'structured', 'cli', '未取得聊天创建回执。')
  const sessionId = text(outcome.sessionId, 1000)
  return { state: prompt.outcome === 'journaled' && typeof prompt.messageId === 'string' && !launch.warning ? 'sent' : 'unknown',
    surface: 'chat', sessionId, ...(handle ? { handle } : {}), ...reason }
}
/// 宿主返回的降级原因枚举转成人话；未知枚举按“未能确定”说明，不猜测。
export function surfaceNote(receipt: LaunchReceipt): string {
  if (receipt.surface === 'terminal') {
    const why: Record<string, string> = {
      user_default: '已按你在 Orca 的 Chat | CLI 设置以终端启动。',
      requested: '本次按终端启动。',
      agent_without_structured_session: '该 Agent 在本机没有聊天界面，已按终端启动。',
      remote_execution_host: '目标项目运行在远端主机，聊天界面不可用，已按终端启动。',
      structured_sessions_unavailable: '本宿主未启用聊天会话，已按终端启动。',
      structured_support_unknown: '宿主无法确认该 Agent 是否支持聊天，已按终端启动。',
      structured_unsupported_on_host: '执行主机不支持该 Agent 的聊天界面，已按终端启动。',
      wsl_execution_runtime: 'WSL 执行环境的聊天界面不可用，已按终端启动。',
      codex_on_windows: 'Windows 上 Codex 未使用聊天界面，已按终端启动。',
      chat_unavailable_on_windows: 'Windows 上聊天界面不可用，已按终端启动。',
      chat_runtime_not_installed: '该 Agent 的聊天运行组件未安装，已按终端启动。',
      reused_terminal: '复用了已有终端，已按终端启动。',
      tui_launch_command: '该 Agent 使用了自定义启动命令，已按终端启动。'
    }
    return (receipt.launchReason ? why[receipt.launchReason] : undefined) ?? 'Orca 以终端而非聊天启动了该 Agent。'
  }
  return ''
}
