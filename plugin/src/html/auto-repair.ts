import {
  AUTO_REPAIR_CONCURRENCY_MAX,
  AUTO_REPAIR_INTERVAL_MAX,
  AUTO_REPAIR_INTERVAL_MIN,
  type AutoRepairConfig,
  type AutoRepairStatus
} from '../domain/auto-repair.ts'
import type { InstalledAgents } from '../adapters/orca-cli.ts'
import type { Option } from '../domain/model.ts'
import { button, el, input, message, notice, request, select } from './dom.ts'

export type AutoRepairContext = {
  team: string
  connected: boolean
  projects: Option[]
  projectId: string
  projectName: string
}

type LocalChoice = Pick<AutoRepairConfig, 'projectId' | 'projectName' | 'intervalSeconds' | 'agentId'> & { concurrency: string }
const validConcurrency = (value: string) => /^[1-9]\d*$/.test(value) && Number(value) <= AUTO_REPAIR_CONCURRENCY_MAX
const defaults = (context: AutoRepairContext): LocalChoice => ({
  projectId: context.projectId,
  projectName: context.projectName,
  concurrency: '3',
  intervalSeconds: 60,
  agentId: null
})

/// 预览和执行是独立授权；已有预览设置不能隐式升级为执行。
export class AutoRepairView {
  readonly element = el('section', 'card stack auto-repair')
  private context: AutoRepairContext = { team: '', connected: false, projects: [], projectId: 'all', projectName: '' }
  private local = defaults(this.context)
  private data?: AutoRepairStatus
  private agentInventory?: InstalledAgents
  private agentsLoading = false
  private agentsFailed = false
  private agentsCheckedAt = 0
  private status = '正在读取自动修复状态…'
  private failed = false
  private busy = false
  private dirty = false
  private initialized = false
  private generation = 0
  private controller = new AbortController()
  private timer?: ReturnType<typeof setInterval>
  private disposed = false

  constructor() {
    this.render()
    this.timer = setInterval(() => {
      // 离开 Bug 页后暂停轮询；节点复用返回时自然恢复。
      if (!this.disposed && this.element.isConnected) {
        void this.load()
        void this.loadAgents()
      }
    }, 5000)
  }

  dispose(): void {
    this.disposed = true
    this.generation++
    this.controller.abort()
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }

  /// 复用面板节点，只在团队或连接身份变化时重置未保存的设置。
  setContext(context: AutoRepairContext): void {
    const previous = this.context
    this.context = context
    if (!this.initialized) {
      this.initialized = true
      this.local = defaults(context)
      void this.load()
      void this.loadAgents()
      return
    }
    if (previous.team !== context.team || previous.connected !== context.connected) {
      this.controller.abort()
      this.controller = new AbortController()
      this.generation++
      this.busy = false
      this.dirty = false
      this.local = defaults(context)
      this.agentInventory = undefined
      this.agentsLoading = false
      this.agentsFailed = false
      this.agentsCheckedAt = 0
      this.data = undefined
      this.failed = false
      this.status = '正在读取自动修复状态…'
      void this.load()
      void this.loadAgents()
    }
    this.render()
  }

  private async load(): Promise<void> {
    if (this.disposed || this.busy) return
    this.busy = true
    const generation = ++this.generation
    try {
      const data = await request<AutoRepairStatus>('auto.status', { team: this.context.team || undefined }, this.controller.signal)
      if (this.disposed || generation !== this.generation) return
      this.busy = false
      this.accept(data)
    } catch (error) {
      if (this.disposed || generation !== this.generation) return
      this.busy = false
      this.data = undefined
      this.failed = true
      this.status = message(error)
      this.render()
    }
  }

  // Agent 清单单独刷新；Orca 不可用不阻塞队列状态读取或 Bug 收集。
  private async loadAgents(): Promise<void> {
    if (!this.context.team || !this.context.connected || this.agentsLoading || Date.now() - this.agentsCheckedAt < 30_000) return
    const signal = this.controller.signal
    this.agentsLoading = true
    try {
      this.agentInventory = await request<InstalledAgents>('auto.agents', undefined, signal)
      this.agentsFailed = false
    } catch {
      if (signal.aborted) return
      this.agentInventory = undefined
      this.agentsFailed = true
    } finally {
      if (!signal.aborted) {
        this.agentsCheckedAt = Date.now()
        this.agentsLoading = false
        this.render()
      }
    }
  }

  private accept(data: AutoRepairStatus): void {
    if (!data.config && (this.data?.config || (data.reapprovalRequired && !this.data?.reapprovalRequired))) {
      this.local = defaults(this.context)
      this.dirty = false
    }
    this.data = data
    this.failed = false
    this.status = ''
    if (data.config && !data.teamMismatch && !this.dirty) {
      this.local = {
        projectId: data.config.projectId,
        projectName: data.config.projectName,
        concurrency: String(data.config.concurrency),
        intervalSeconds: data.config.intervalSeconds,
        agentId: data.config.agentId
      }
    }
    this.render()
  }

  /// 任何配置变更都重新读取一次；失败保留已显示数据并明确提示。
  private async run(action: (signal: AbortSignal) => Promise<AutoRepairStatus>, saved = false): Promise<void> {
    if (this.busy || this.disposed) return
    this.busy = true
    const generation = ++this.generation
    this.render()
    try {
      const data = await action(this.controller.signal)
      if (this.disposed || generation !== this.generation) return
      if (saved) this.dirty = false
      this.accept(data)
    } catch (error) {
      if (this.disposed || generation !== this.generation) return
      this.failed = true
      this.status = message(error)
    } finally {
      if (generation === this.generation) {
        this.busy = false
        this.render()
      }
    }
  }

  private configure(enabled: boolean, mode: AutoRepairConfig['mode'] = this.config()?.mode ?? 'preview'): void {
    if (!this.context.team || !validConcurrency(this.local.concurrency)) return
    void this.run(signal => request<AutoRepairStatus>('auto.configure', {
      team: this.context.team,
      projectId: this.local.projectId,
      projectName: this.local.projectId === 'all' ? '' : this.local.projectName,
      concurrency: Number(this.local.concurrency),
      intervalSeconds: this.local.intervalSeconds,
      agentId: this.local.agentId,
      enabled, mode
    }, signal), true)
  }

  private pause(): void {
    void this.run(signal => request<AutoRepairStatus>('auto.pause', { team: this.context.team || undefined, reason: '手动暂停' }, signal))
  }

  private scan(): void {
    void this.run(signal => request<AutoRepairStatus>('auto.tick', { team: this.context.team }, signal))
  }

  private change(change: () => void): void {
    change()
    this.dirty = true
    this.render()
  }

  private projectOptions(): { value: string; label: string }[] {
    const options = new Map<string, string>([['all', '全部项目']])
    for (const project of this.context.projects) if (!options.has(project.id)) options.set(project.id, project.name)
    if (this.local.projectId !== 'all' && !options.has(this.local.projectId))
      options.set(this.local.projectId, this.local.projectName || '已选项目（本次尚未读取）')
    return [...options].map(([value, label]) => ({ value, label }))
  }

  private config(): AutoRepairConfig | null {
    return this.data?.config ?? null
  }

  private render(): void {
    if (this.disposed) return
    const active = document.activeElement
    const focusId = active instanceof HTMLElement ? active.id : ''
    const selection = active instanceof HTMLInputElement && this.element.contains(active)
      ? [active.selectionStart, active.selectionEnd] as const : null
    const data = this.data
    const config = data?.teamMismatch ? null : this.config()
    const enabled = config?.enabled === true
    const teamReady = !!this.context.team && this.context.connected
    const working = data?.sessionsKnown ? data.working : '—'
    const limit = config?.concurrency ?? 3
    const stat = (value: string, label: string, dim = false) =>
      el('div', dim ? 'auto-repair-metric is-dim' : 'auto-repair-metric',
        el('strong', '', value), el('span', '', label))
    // 四项固定指标；缺数据时保留占位，不用 0 冒充已知。
    const stats = el('div', 'auto-repair-stats',
      stat(`${working} / ${limit}`, config && config.projectId !== 'all' ? '项目执行中' : '总执行中'),
      stat(data && !data.accessWait ? String(data.queued) : '—', '排队'),
      stat(data && !data.accessWait ? String(data.skipped) : '—', '已跳过'),
      stat(!data?.accessWait && (data?.coverage === 'reconciled' || data?.coverage === 'incomplete' || data?.coverage === 'stale')
        ? String(data.matched) : '—', '已匹配', true))
    const queueNote = data && (data.blocked > 0 || data.waiting > 0)
      ? el('p', 'auto-repair-note', `阻塞 ${data.blocked} · 等待 ${data.waiting}${data.coverage === 'reconciled' ? ` · 展示 ${data.items.length}` : ''}`)
      : null
    const badge = el('span', 'auto-repair-badge', data?.accessWait
      ? data.accessWait === 'login' ? '等待 ONES 登录' : '等待重新检查'
      : enabled ? (config.mode === 'execute' ? '自动修复运行中' : '预览运行中')
      : data?.reapprovalRequired ? '需重新启用' : config?.pausedReason ? '已暂停' : data?.canPause ? '等待重新检查' : '未启用')
    badge.dataset.state = enabled && !data?.accessWait ? 'running'
      : (data?.accessWait || config?.pausedReason || data?.reapprovalRequired || data?.canPause) ? 'paused' : 'idle'
    const projectField = select(
      '自动修复项目',
      this.local.projectId,
      this.projectOptions(),
      value => {
        const project = this.projectOptions().find(option => option.value === value)
        this.change(() => {
          this.local.projectId = value
          this.local.projectName = value === 'all' ? '' : project?.label ?? ''
        })
      },
      this.busy || !teamReady
    )
    projectField.classList.add('auto-repair-field')
    const invalidLimit = !validConcurrency(this.local.concurrency)
    const concurrencyField = input(
      '自动修复并发',
      this.local.concurrency,
      value => this.change(() => { this.local.concurrency = value }),
      { disabled: this.busy || !teamReady }
    )
    const limitInput = concurrencyField.querySelector('input')!
    limitInput.inputMode = 'numeric'
    limitInput.placeholder = `1–${AUTO_REPAIR_CONCURRENCY_MAX}`
    limitInput.setAttribute('aria-invalid', String(invalidLimit))
    if (invalidLimit) {
      const error = el('span', 'auto-repair-limit-error', `请输入 1–${AUTO_REPAIR_CONCURRENCY_MAX} 的整数`)
      error.id = 'auto-repair-limit-error'
      limitInput.setAttribute('aria-describedby', error.id)
      concurrencyField.append(error)
    }
    const intervals = [30, 60, 120, 300].filter(value => value >= AUTO_REPAIR_INTERVAL_MIN && value <= AUTO_REPAIR_INTERVAL_MAX)
    const intervalField = select(
      '自动修复间隔',
      String(this.local.intervalSeconds),
      intervals.map(value => ({ value: String(value), label: value < 60 ? `${value} 秒` : `${value / 60} 分钟` })),
      value => this.change(() => { this.local.intervalSeconds = Number(value) }),
      this.busy || !teamReady
    )
    const agentId = this.local.agentId
    const agents = this.agentInventory?.agents ?? []
    const preferred = agents.find(agent => agent.preferred)
    const missingAgent = agentId !== null && !agents.some(agent => agent.id === agentId)
    const agentOptions = [
      { value: '', label: preferred ? `跟随 Orca 默认（${preferred.name}）` : '跟随 Orca 默认' },
      ...agents.map(agent => ({ value: agent.id, label: agent.name }))
    ]
    if (missingAgent)
      agentOptions.push({ value: agentId, label: `${agentId}（${this.agentInventory ? '不可用' : '待核实'}）` })
    const agentField = select(
      '默认 Agent',
      agentId ?? '',
      agentOptions,
      value => this.change(() => { this.local.agentId = value || null }),
      this.busy || !teamReady
    )
    const controls = el('div', 'auto-repair-controls', projectField, agentField, concurrencyField, intervalField)
    const actions = el('div', 'auto-repair-actions',
      !data?.accessWait && (!enabled || config?.mode !== 'execute')
        ? button('启用自动修复', () => this.configure(true, 'execute'), invalidLimit || this.busy || !teamReady || this.agentsFailed || missingAgent || (!agentId && !preferred), 'is-primary')
        : null,
      enabled || data?.canPause
        ? button('暂停自动修复', () => this.pause(), this.busy, 'is-primary')
        : button('启用预览', () => this.configure(true, 'preview'), invalidLimit || this.busy || !teamReady, 'is-ghost'),
      config && this.dirty
        ? button(enabled && config.mode === 'execute' ? '应用并按新设置派发' : '应用设置', () => this.configure(enabled), invalidLimit || this.busy || !teamReady, 'is-ghost')
        : null,
      data?.pauseUnsaved ? button('重试保存暂停状态', () => this.pause(), this.busy, 'is-ghost') : null,
      !enabled && data?.capacityHold
        ? button('已核对上次会话，释放占用', () => this.run(signal => request<AutoRepairStatus>('auto.acknowledgeCapacity',
          { team: this.context.team, token: data.capacityHold }, signal)), this.busy || !teamReady, 'is-ghost')
        : null,
      button('立即检查', () => this.scan(), this.busy || !teamReady || !(enabled || data?.canPause), 'is-ghost')
    )
    const messages = [
      !teamReady && !data?.accessWait ? notice('请先登录 ONES 并选择团队。') : null,
      this.agentsFailed ? notice('无法读取本机 Orca 的 Agent 清单；已保留选择，不影响预览。', true) : null,
      missingAgent && this.agentInventory ? notice(`已选 Agent「${agentId}」不可用，请重新选择。仍会收集 Bug，不会改用其他 Agent。`, true) : null,
      this.agentInventory?.note && !missingAgent ? notice(this.agentInventory.note) : null,
      this.agentInventory && agents.length > 0 && !preferred && agentId === null ? notice('Orca 未标记默认 Agent，也可在此指定一个。') : null,
      data?.pauseUnsaved ? notice('暂停仅在本次会话有效。请在重启 Orca 前重试保存。', true) : null,
      data?.capacityHold ? notice('上次启动的会话占用待核实。能从 Orca 会话清单确认时会继续；否则请暂停队列，手动确认会话已结束后再释放占用。') : null,
      data?.atCapacity ? notice('当前已满载；继续收集 Bug，暂不派发。') : null,
      data?.teamMismatch ? notice('自动修复正为另一个团队运行；在此启用会改用当前团队。') : null,
      data?.coverage === 'incomplete' ? notice('扫描不完整；待核对的 Bug 不计入已发现数。') : null,
      data?.coverage === 'stale' && !data.accessWait ? notice(data.lastScanAt ? '本轮扫描失败，下方为上次快照。' : '本轮扫描失败，尚无队列。', true) : null,
      data?.lastError ? notice(data.lastError, true) : null,
      config?.pausedReason ? notice(config.pausedReason, true) : null,
      data && !data.sessionsKnown ? notice('未能读取 Orca 会话，无法统计当前执行数。', true) : null,
      this.failed ? notice(this.status, true) : null
    ].filter((node): node is HTMLElement => node !== null)
    this.element.replaceChildren(
      el('div', 'auto-repair-head',
        el('h2', '', '自动修复队列'),
        el('span', 'header-spacer'),
        el('span', 'auto-repair-state',
          el('span', 'auto-repair-dot' + (badge.dataset.state === 'running' ? ' is-running' : '')),
          el('span', 'auto-repair-time', data?.lastScanAt
            ? `上次检查 ${new Date(data.lastScanAt).toLocaleTimeString()}`
            : '尚未检查')),
        badge
      ),
      stats,
      ...(queueNote ? [queueNote] : []),
      controls,
      actions,
      ...messages,
      this.renderItems(data)
    )
    const focused = focusId && this.element.querySelector<HTMLElement>(`#${CSS.escape(focusId)}`)
    if (focused) {
      focused.focus({ preventScroll: true })
      if (focused instanceof HTMLInputElement && selection) focused.setSelectionRange(...selection)
    }
  }

  private renderItems(data: AutoRepairStatus | undefined): HTMLElement {
    const items = data?.items ?? []
    if (!items.length)
      return el('p', 'muted', data?.coverage === 'reconciled' ? '当前没有符合项目和状态的缺陷。'
        : data ? '暂无可展示的条目。' : '正在读取队列…')
    const headings = ['编号', 'Bug', '结果'].map(label => {
      const heading = el('th', '', label)
      heading.scope = 'col'
      return heading
    })
    const rows = items.map(item => {
      const title = el('span', 'auto-repair-title', item.name)
      title.title = item.name
      const result = item.state === 'queued'
        ? el('span', 'auto-repair-result', '已排队')
        : el('span', item.state === 'dispatched' ? 'auto-repair-result' : 'auto-repair-result is-skipped', item.reason || '跳过')
      result.title = result.textContent ?? ''
      return el('tr', 'auto-repair-row',
        el('td', 'auto-repair-number', `#${item.number}`),
        el('td', 'auto-repair-bug', title, el('span', 'auto-repair-sub', `${item.projectName} · ${item.status}`)),
        el('td', 'auto-repair-outcome', result))
    })
    const region = el('div', 'auto-repair-items',
      el('table', 'auto-repair-table',
        el('caption', 'sr-only', '自动修复队列'),
        el('thead', '', el('tr', '', ...headings)),
        el('tbody', '', ...rows)))
    region.tabIndex = 0
    region.setAttribute('role', 'region')
    region.setAttribute('aria-label', '自动修复队列表格')
    return region
  }
}
