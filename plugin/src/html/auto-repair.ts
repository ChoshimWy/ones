import {
  AUTO_REPAIR_CONCURRENCY_MAX,
  AUTO_REPAIR_INTERVAL_MAX,
  AUTO_REPAIR_INTERVAL_MIN,
  type AutoRepairConfig,
  type AutoRepairStatus
} from '../domain/auto-repair.ts'
import type { Option } from '../domain/model.ts'
import { button, el, message, notice, request, row, select, text } from './dom.ts'

export type AutoRepairContext = {
  team: string
  connected: boolean
  projects: Option[]
  projectId: string
  projectName: string
}

type LocalChoice = { projectId: string; projectName: string; concurrency: number; intervalSeconds: number }

/// Bug 页内的只读自动修复队列。本阶段只展示筛选结果，绝不启动 Agent 或写 ONES。
export class AutoRepairView {
  readonly element = el('section', 'card stack auto-repair')
  private context: AutoRepairContext = { team: '', connected: false, projects: [], projectId: 'all', projectName: '' }
  private local: LocalChoice = { projectId: 'all', projectName: '', concurrency: 3, intervalSeconds: 60 }
  private data?: AutoRepairStatus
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
      if (!this.busy && !this.disposed && this.element.isConnected) void this.load()
    }, 5000)
  }

  dispose(): void {
    this.disposed = true
    this.generation++
    this.controller.abort()
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }

  /// 面板每次重建都复用同一节点；只有团队或项目范围实质变化时才重置默认值。
  setContext(context: AutoRepairContext): void {
    const previous = this.context
    this.context = context
    if (!this.initialized) {
      this.initialized = true
      this.local.projectId = context.projectId
      this.local.projectName = context.projectName
      void this.load()
      return
    }
    if (previous.team !== context.team) {
      this.controller.abort()
      this.controller = new AbortController()
      this.generation++
      this.busy = false
      this.dirty = false
      this.local.projectId = context.projectId
      this.local.projectName = context.projectName
      this.data = undefined
      this.failed = false
      this.status = '正在读取自动修复状态…'
      void this.load()
    }
    this.render()
  }

  private async load(): Promise<void> {
    if (this.disposed || this.busy) return
    if (!this.context.team) {
      this.data = undefined
      this.failed = false
      this.status = '请先登录 ONES 并选择团队。'
      this.render()
      return
    }
    this.busy = true
    const generation = ++this.generation
    try {
      const data = await request<AutoRepairStatus>('auto.status', { team: this.context.team }, this.controller.signal)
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

  private accept(data: AutoRepairStatus): void {
    this.data = data
    this.failed = false
    this.status = ''
    if (data.config && !data.teamMismatch && !this.dirty) {
      this.local = {
        projectId: data.config.projectId,
        projectName: data.config.projectName,
        concurrency: data.config.concurrency,
        intervalSeconds: data.config.intervalSeconds
      }
    }
    this.render()
  }

  /// 任何配置变更都重新读取一次；失败保留已显示数据并明确提示。
  private async run(action: () => Promise<AutoRepairStatus>): Promise<void> {
    if (this.busy || this.disposed) return
    this.busy = true
    const generation = ++this.generation
    this.render()
    try {
      const data = await action()
      if (this.disposed || generation !== this.generation) return
      this.dirty = false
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

  private enable(): void {
    if (!this.context.team) return
    void this.run(() => request<AutoRepairStatus>('auto.configure', {
      team: this.context.team,
      projectId: this.local.projectId,
      projectName: this.local.projectId === 'all' ? '' : this.local.projectName,
      concurrency: this.local.concurrency,
      intervalSeconds: this.local.intervalSeconds,
      enabled: true
    }))
  }

  private pause(): void {
    void this.run(() => request<AutoRepairStatus>('auto.pause', { team: this.context.team, reason: '手动暂停' }))
  }

  private scan(): void {
    void this.run(() => request<AutoRepairStatus>('auto.tick', { team: this.context.team }))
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
    const data = this.data
    const config = data?.teamMismatch ? null : this.config()
    const enabled = config?.enabled === true
    const teamReady = !!this.context.team && this.context.connected
    const working = data?.sessionsKnown ? data.working : '—'
    const limit = config?.concurrency ?? this.local.concurrency
    const metrics = el('div', 'auto-repair-metrics',
      el('span', 'auto-repair-metric', '当前执行 ', el('strong', '', `${working} / ${limit}`)),
      data && (data.blocked > 0 || data.waiting > 0)
        ? el('span', 'auto-repair-metric', `阻塞 ${data.blocked} · 等待 ${data.waiting}`)
        : null,
      el('span', 'auto-repair-metric', data?.coverage === 'reconciled'
        ? `已匹配 ${data.matched} · 展示 ${data.items.length}`
        : data?.coverage === 'incomplete' || (data?.coverage === 'stale' && data.lastScanAt)
          ? `已发现 ${data.matched} · 展示 ${data.items.length}`
          : '尚无已核对队列'),
      data?.items.length ? el('span', 'auto-repair-metric', `排队 ${data.queued} · 跳过 ${data.skipped}`) : null,
      el('span', 'auto-repair-metric', data?.lastScanAt
        ? `上次检查 ${new Date(data.lastScanAt).toLocaleTimeString()}`
        : '尚未检查')
    )
    const badge = el('span', 'auto-repair-badge', enabled ? '预览运行中'
      : data?.reapprovalRequired ? '需重新启用' : config?.pausedReason ? '已暂停' : '未启用')
    badge.dataset.state = enabled ? 'running' : (config?.pausedReason || data?.reapprovalRequired) ? 'paused' : 'idle'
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
    const concurrencyField = select(
      '自动修复并发',
      String(this.local.concurrency),
      Array.from({ length: AUTO_REPAIR_CONCURRENCY_MAX }, (_, index) => ({ value: String(index + 1), label: `${index + 1} 个` })),
      value => this.change(() => { this.local.concurrency = Number(value) }),
      this.busy || !teamReady
    )
    const intervals = [30, 60, 120, 300].filter(value => value >= AUTO_REPAIR_INTERVAL_MIN && value <= AUTO_REPAIR_INTERVAL_MAX)
    const intervalField = select(
      '自动修复间隔',
      String(this.local.intervalSeconds),
      intervals.map(value => ({ value: String(value), label: value < 60 ? `${value} 秒` : `${value / 60} 分钟` })),
      value => this.change(() => { this.local.intervalSeconds = Number(value) }),
      this.busy || !teamReady
    )
    const controls = el('div', 'auto-repair-controls', projectField, concurrencyField, intervalField)
    const actions = row(
      enabled
        ? button('暂停自动修复', () => this.pause(), this.busy)
        : button('启用预览', () => this.enable(), this.busy || !teamReady),
      enabled && this.dirty
        ? button('应用设置', () => this.enable(), this.busy || !teamReady)
        : null,
      button('立即检查', () => this.scan(), this.busy || !teamReady || !enabled)
    )
    const messages = [
      !teamReady ? notice('请先登录 ONES 并选择团队。') : null,
      data?.atCapacity ? notice('当前已满载；预览仍会继续收集 Bug。') : null,
      data?.teamMismatch ? notice('自动修复正为另一个团队运行；在此启用会改用当前团队。') : null,
      data?.coverage === 'incomplete' ? notice('扫描不完整；待核对的 Bug 不计入已发现数。') : null,
      data?.coverage === 'stale' ? notice(data.lastScanAt ? '本轮扫描失败，下方为上次快照。' : '本轮扫描失败，尚无队列。', true) : null,
      data?.lastError ? notice(data.lastError, true) : null,
      config?.pausedReason ? notice(config.pausedReason, true) : null,
      data && !data.sessionsKnown ? notice('未能读取 Orca 会话，无法统计当前执行数。', true) : null,
      this.failed ? notice(this.status, true) : null
    ].filter((node): node is HTMLElement => node !== null)
    this.element.replaceChildren(
      el('div', 'auto-repair-head',
        el('h2', '', '自动修复队列'),
        badge
      ),
      text('只读预览：持续收集符合项目和状态的缺陷并排队，本阶段不改 ONES、不创建 Worktree、不启动 Agent。', true),
      metrics,
      controls,
      actions,
      ...messages,
      this.renderItems(data)
    )
    if (focusId && this.element.querySelector(`#${CSS.escape(focusId)}`))
      document.getElementById(focusId)?.focus({ preventScroll: true })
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
        : el('span', 'auto-repair-result is-skipped', item.reason || '跳过')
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
