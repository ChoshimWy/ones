import type { Status, Site, Task, Option, TaskPage } from '../domain/model.ts'
import {
  arrowIcon,
  button,
  card,
  check,
  el,
  input,
  message,
  notice,
  request,
  row,
  select,
  stack,
  text
} from './dom.ts'
import { icon } from './icons.ts'
import { ImplementationView } from './implementation.ts'
import { DetailView } from './detail.ts'
import { HoursView } from './hours.ts'
import { AutoRepairView } from './auto-repair.ts'

export class WorkbenchUI {
  status: Status | null = null
  team = ''
  busy = false
  error = ''
  info = ''
  readonly hours = new HoursView(this)
  private tab = 'bugs'
  private epoch = 0
  private controller?: AbortController
  private disposed = false
  private implementation?: ImplementationView
  private autoView?: AutoRepairView
  /// 详情往返只保留本身份的滚动位置。
  private implementationScroll = 0
  private bugScroll = 0
  private bugHorizontalScroll = 0
  private bugObserver?: IntersectionObserver
  private detail?: DetailView
  private accounts: Record<Site, string> = { ones: '', coho: '' }
  private passwords: Record<Site, string> = { ones: '', coho: '' }
  private httpConsent = false
  private rememberChoice: Partial<Record<Site, boolean>> = {}
  private authRecovery = false
  /// 已读取批次连续展示；接口游标不作为界面页码。
  private bugs: Task[] = []
  private next: string | null = null
  private cursors = new Set<string>()
  private bugController?: AbortController
  private bugGeneration = 0
  private bugLoading = false
  private bugLoaded = false
  private bugError = ''
  private project = 'all'
  private projectName = ''
  private statuses: string[] | null = ['待处理', '重新打开', '修复中']
  private catalog: Option[] | null = null
  private expanded = false
  private statusSync?: Promise<void>
  private syncAgain = false
  private readonly onResume = () => {
    if (document.visibilityState === 'visible') void this.syncStatus()
  }
  private readonly onAuthInvalid = () => { this.authRecovery = true; void this.syncStatus() }
  private syncStatus(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.statusSync) {
      this.syncAgain = true
      return this.statusSync
    }
    const epoch = this.epoch
    this.statusSync = (async () => {
      try {
        const status = await request<Status>('status')
        if (!this.disposed && epoch === this.epoch) {
          // Focus can arrive between pointerdown and click in the host WebView.
          // Preserve live controls when the authoritative display state is unchanged.
          const changed = JSON.stringify(this.status) !== JSON.stringify(status) || this.authRecovery
          this.acceptStatus(status)
          if (this.authRecovery) {
            this.authRecovery = false
            this.error = ''
            this.bugError = ''
            this.info = status.ones.connected && status.coho.connected
              ? '登录已恢复，请重新读取数据；未自动重试任何写入。'
              : '登录状态已更新，请检查未登录的平台；未自动重试任何写入。'
          }
          if (changed) this.render()
        }
      } catch (error) {
        if (!this.disposed && epoch === this.epoch) {
          const nextError = message(error)
          if (this.error !== nextError) {
            this.error = nextError
            this.render()
          }
        }
      }
    })().finally(() => {
      this.statusSync = undefined
      if (this.syncAgain) {
        this.syncAgain = false
        void this.syncStatus()
      }
    })
    return this.statusSync
  }
  constructor(private root: HTMLElement) {
    window.addEventListener('focus', this.onResume)
    document.addEventListener('visibilitychange', this.onResume)
    window.addEventListener('workbench-auth-invalid', this.onAuthInvalid)
    void this.start()
  }
  private async start(): Promise<void> {
    await this.refresh()
    if (!this.disposed && this.tab === 'bugs') void this.loadBugs()
  }
  async run<T>(
    action: (signal: AbortSignal) => Promise<T>,
    accept: (value: T) => void
  ): Promise<void> {
    if (this.busy || this.disposed) return
    this.busy = true
    this.error = ''
    this.info = ''
    const controller = new AbortController(),
      epoch = this.epoch
    this.controller = controller
    this.render()
    try {
      const value = await action(controller.signal)
      if (epoch === this.epoch && !this.disposed) accept(value)
    } catch (error) {
      if (epoch === this.epoch && !this.disposed) this.error = message(error)
    } finally {
      if (this.controller === controller) {
        this.controller = undefined
        this.busy = false
        this.render()
      }
    }
  }
  invalidate(): void {
    this.epoch++
  }
  invalidateDay(): void {
    this.invalidate()
    this.hours.clearDay()
  }
  /// 导航或筛选变化取消读取并断开观察器，拒绝旧响应回写。
  private cancelBugs(): void {
    this.bugObserver?.disconnect()
    this.bugGeneration++
    this.bugController?.abort()
    this.bugController = undefined
    this.bugLoading = false
  }
  /// 身份或团队变化时清除业务缓存与位置，禁止沿用上一账号的列表。
  private clearBusiness(): void {
    this.implementationScroll = 0
    this.bugScroll = 0
    this.bugHorizontalScroll = 0
    this.implementation?.dispose()
    this.implementation = undefined
    this.autoView?.dispose()
    this.autoView = undefined
    this.detail?.dispose()
    this.detail = undefined
    this.cancelBugs()
    this.invalidateDay()
    this.hours.clear()
    this.bugs = []
    this.next = null
    this.cursors.clear()
    this.bugLoaded = false
    this.bugError = ''
    this.project = 'all'
    this.projectName = ''
    this.statuses = ['待处理', '重新打开', '修复中']
    this.catalog = null
    this.expanded = false
  }
  private acceptStatus(status: Status): void {
    const team = status.teams.some((t) => t.id === this.team)
      ? this.team
      : status.teams.length === 1
        ? status.teams[0].id
        : ''
    if (
      team !== this.team ||
      this.status?.identity !== status.identity ||
      this.status?.ones.label !== status.ones.label ||
      this.status?.ones.connected !== status.ones.connected ||
      this.status?.coho.label !== status.coho.label ||
      this.status?.coho.connected !== status.coho.connected
    )
      this.clearBusiness()
    this.team = team
    this.status = status
    if (this.tab === 'hours') queueMicrotask(() => { if (!this.disposed && this.tab === 'hours') this.hours.enter() })
    for (const site of ['ones', 'coho'] as const) {
      if (!this.accounts[site] && status[site].savedLogin) this.accounts[site] = status[site].savedLogin!.account
    }
  }
  private async refresh(): Promise<void> {
    await this.run(
      (signal) => request<Status>('status', undefined, signal),
      (value) => this.acceptStatus(value)
    )
  }
  private async login(site: Site): Promise<void> {
    if (this.busy) return
    this.clearBusiness()
    let password = this.passwords[site]
    this.passwords[site] = ''
    try {
      await this.run(
        (signal) =>
          request<Status>(
            'auth.login',
            { site, account: this.accounts[site], password, httpAcknowledged: this.httpConsent, remember: this.rememberChoice[site] ?? !!this.status?.[site].savedLogin },
            signal
          ),
        (value) => {
          delete this.rememberChoice[site]
          this.acceptStatus(value)
          this.info = '已完成认证与身份回读。'
        }
      )
    } finally {
      password = ''
      this.passwords[site] = ''
    }
  }
  private logout(site: Site): void {
    if (this.busy) return
    this.clearBusiness()
    this.passwords[site] = ''
    void this.run(
      (signal) => request<Status>('auth.logout', { site }, signal),
      (value) => { delete this.rememberChoice[site]; this.acceptStatus(value) }
    )
  }
  private async remember(site: Site, enabled: boolean): Promise<void> {
    this.rememberChoice[site] = enabled
    if (!enabled && this.status?.[site].savedLogin) {
      await this.run(
        signal => request<Status>('auth.forget', { site }, signal),
        value => { this.acceptStatus(value); this.info = '已删除该平台保存的账号密码。' }
      )
      delete this.rememberChoice[site]
    }
    this.render()
  }
  private cancel(): void {
    this.epoch++
    this.controller?.abort()
    this.passwords = { ones: '', coho: '' }
    this.error = '操作已取消；若刚提交登录，请刷新连接状态。'
    this.render()
  }
  /// 切换页面；从缺陷详情返回时保留筛选和滚动位置。
  changeTab(value: string): void {
    if (this.busy) return
    if (value === 'implementation') { this.showImplementation(); return }
    if (value === this.tab) return
    const returningToBugs = value === 'bugs' && !!this.detail
    if (this.tab === 'hours') this.hours.leave()
    if (this.tab === 'bugs') this.cancelBugs()
    if (this.tab === 'implementation') {
      this.implementation?.dispose()
      this.implementation = undefined
      this.detail?.dispose()
      this.detail = undefined
    }
    this.tab = value
    this.passwords = { ones: '', coho: '' }
    this.error = ''
    this.info = ''
    this.render(returningToBugs ? this.bugScroll : 0)
    if (value === 'hours') this.hours.enter()
    if (value === 'bugs') {
      if (!returningToBugs || !this.bugLoaded) void this.loadBugs()
    }
  }
  /// 重建实施列表时恢复详情进入前的位置。
  private showImplementation(): void {
    this.hours.leave()
    this.passwords = { ones: '', coho: '' }
    this.cancelBugs()
    this.detail?.dispose()
    this.detail = undefined
    this.implementation?.dispose()
    this.tab = 'implementation'
    this.error = ''
    this.info = ''
    this.implementation = new ImplementationView(
      this.status?.ones.connected ? this.team : '',
      (task, updateStatus) => this.openDetail(task, true, updateStatus),
      this.implementationScroll
    )
    this.render()
  }
  private openDetail(task: Task, fromImplementation = false, updateStatus = false): void {
    if (fromImplementation) this.implementationScroll = window.scrollY
    else {
      this.bugScroll = window.scrollY
      this.bugHorizontalScroll = this.root.querySelector('.bug-items')?.scrollLeft ?? 0
    }
    this.implementation?.dispose()
    this.implementation = undefined
    this.cancelBugs()
    this.detail?.dispose()
    this.tab = 'implementation'
    this.error = ''
    this.info = ''
    this.detail = new DetailView(this.team, task.id, fromImplementation ? '返回执行记录' : '返回我的 Bug', updateStatus)
    this.detail.updated = () => this.loadBugs()
    this.detail.back = () => fromImplementation ? this.showImplementation() : this.changeTab('bugs')
    this.render(0)
  }
  /// 显式刷新清空游标，后续滚动只追加读取。
  async loadBugs(): Promise<void> {
    this.cancelBugs()
    this.bugs = []
    this.bugScroll = 0
    this.bugHorizontalScroll = 0
    this.next = ''
    this.cursors.clear()
    this.bugLoaded = false
    this.bugError = ''
    this.catalog = null
    this.expanded = false
    this.render(0)
    await this.loadMoreBugs()
  }
  /// 权威缓存上的筛选结果；禁止先截取远端页再筛选。
  private filteredBugs(): Task[] {
    return this.bugs.filter(task =>
      (this.project === 'all' || task.project.id === this.project) &&
      (this.statuses === null || this.statuses.includes(task.status.name))
    )
  }
  /// 筛选在完整已读缓存上执行；没有匹配项时继续读取，不把远端首批当全部。
  private resetBugList(): void {
    this.cancelBugs()
    this.bugError = ''
    this.bugHorizontalScroll = 0
    this.render(0)
    if (!this.filteredBugs().length) void this.loadMoreBugs()
  }
  private async loadMoreBugs(): Promise<void> {
    if (this.bugLoading || this.next === null || this.statuses?.length === 0 ||
        this.tab !== 'bugs' || !this.status?.ones.connected || !this.team || this.disposed) return
    const generation = this.bugGeneration, epoch = this.epoch, team = this.team
    const controller = new AbortController()
    const current = () => generation === this.bugGeneration && epoch === this.epoch && team === this.team && !this.disposed
    this.bugController = controller
    this.bugLoading = true
    this.bugError = ''
    this.render()
    const previousCount = this.filteredBugs().length
    try {
      // 每次追加至少一个匹配批次；无匹配/空批次继续推进至末尾。
      do {
        const page: TaskPage = await request<TaskPage>('bugs.list', { team, after: this.next! }, controller.signal)
        if (!current()) return
        if (new Set(page.items.map(task => task.id)).size !== page.items.length ||
            page.items.some(task => this.bugs.some(old => old.id === task.id)) ||
            (page.nextCursor !== null && (page.nextCursor === '' || this.cursors.has(page.nextCursor)))) {
          this.next = null
          this.bugError = '缺陷分页重复或未推进，列表不完整，请重新刷新。'
          return
        }
        this.bugs.push(...page.items)
        this.next = page.nextCursor
        this.bugLoaded = true
        if (this.next !== null) this.cursors.add(this.next)
      } while (this.next !== null && this.filteredBugs().length === previousCount)
    } catch (error) {
      if (current()) this.bugError = message(error)
    } finally {
      if (current()) {
        this.bugLoading = false
        this.bugController = undefined
        this.render()
      }
    }
  }
  /// 尾部进入视口时自动追加；错误必须显式重试，避免反复请求。
  private observeBugEnd(): void {
    this.bugObserver?.disconnect()
    const end = this.root.querySelector('.bug-list-end')
    if (!end || this.bugLoading || this.busy || this.bugError || this.next === null) return
    this.bugObserver = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) void this.loadMoreBugs()
    }, { rootMargin: '160px' })
    this.bugObserver.observe(end)
  }
  private loadStatuses(): void {
    this.catalog = null
    void this.run(
      (signal) => request<Option[]>('bugs.statuses', { team: this.team }, signal),
      (value) => {
        this.catalog = value
      }
    )
  }
  teamSelect(): HTMLElement {
    return select(
      'ONES 团队',
      this.team,
      [
        { value: '', label: '请选择当前团队' },
        ...(this.status?.teams ?? []).map((t) => ({ value: t.id, label: t.name }))
      ],
      (value) => {
        this.team = value
        this.clearBusiness()
        this.render()
      },
      this.busy
    )
  }
  private settings(): HTMLElement {
    const login = (site: Site) => {
      const name = site === 'ones' ? 'ONES' : 'Coho',
        connection = this.status?.[site]
      return card(
        site === 'ones' ? 'ONES · 内网项目管理' : 'Coho · 本人考勤',
        text(site === 'ones' ? 'aputureones.com:8088' : 'w.coho.net.cn · ATS', true),
        text(connection?.connected ? connection.label : '未登录', true),
        input(
          site === 'ones' ? 'ONES 邮箱' : 'Coho 账号',
          this.accounts[site],
          (v) => {
            this.accounts[site] = v
            this.render()
          },
          { disabled: this.busy }
        ),
        input(
          name + ' 密码',
          this.passwords[site],
          (v) => {
            this.passwords[site] = v
            this.render()
          },
          { type: 'password', disabled: this.busy }
        ),
        check(
          name + ' 保存账号密码并自动登录',
          this.rememberChoice[site] ?? !!connection?.savedLogin,
          value => { void this.remember(site, value) },
          this.busy
        ),
        connection?.savedLogin
          ? text(connection.savedLogin.paused ? '自动登录已暂停，请手动登录更新凭据。' : connection.savedLogin.retryAfter > Date.now() ? '自动登录暂缓，稍后恢复前台或刷新状态可重试。' : '账号密码已保存于系统保护的凭据库；密码不会回填。', true)
          : text('默认不保存；勾选后在本次登录成功时保存。', true),
        site === 'ones'
          ? check(
              '我确认仅在可信内网使用 HTTP，了解密码及令牌的传输风险',
              this.httpConsent,
              (v) => {
                this.httpConsent = v
                this.render()
              },
              this.busy
            )
          : null,
        row(
          button(
            '登录 ' + name,
            () => this.login(site),
            this.busy ||
              !this.accounts[site] ||
              !this.passwords[site] ||
              (site === 'ones' && !this.httpConsent)
          ),
          button('退出 ' + name, () => this.logout(site), this.busy || (!connection?.connected && !connection?.savedLogin))
        )
      )
    }
    return stack(
      text('仅勾选的平台保存账号密码，用于过期后自动登录；取消勾选或退出会删除。凭据仅存系统保护的插件凭据库，不自动重试业务写入。', true),
      login('ones'),
      (this.status?.teams.length ?? 0) > 1 ? this.teamSelect() : null,
      login('coho'),
      button('刷新连接状态', () => this.refresh(), this.busy)
    )
  }
  /// 渲染当前筛选页及稳定的上一页、下一页入口。
  private bugList(): HTMLElement {
    const projects = new Map(
      this.bugs.map((t) => [t.project.id, { value: t.project.id, label: t.project.name }])
    )
    if (this.project !== 'all' && !projects.has(this.project))
      projects.set(this.project, {
        value: this.project,
        label: this.projectName || '已选项目（本次尚未读取）'
      })
    const auto = (this.autoView ??= new AutoRepairView())
    auto.setContext({
      team: this.status?.ones.connected ? this.team : '',
      connected: !!this.status?.ones.connected,
      projects: [...projects.values()].map(project => ({ id: project.value, name: project.label })),
      projectId: this.project,
      projectName: this.projectName
    })
    const filtered = this.filteredBugs()
    const list = filtered
    const selectedTags = el('div', 'selected-tags')
    const tags = el('div', 'tags', selectedTags)
    for (const name of this.statuses ?? ['全部状态']) {
      const remove = button('×', () => {
        this.statuses = this.statuses === null ? [] : this.statuses.filter((s) => s !== name)
        this.resetBugList()
      })
      remove.setAttribute('aria-label', '移除状态：' + name)
      const count = this.bugs.filter(task =>
        (this.project === 'all' || task.project.id === this.project) &&
        (this.statuses === null || task.status.name === name)
      ).length
      const tag = el('span', 'tag', name, el('span', 'status-count', count), remove)
      tag.dataset.status = name
      tag.title = '当前项目已读取的缺陷数量'
      selectedTags.append(tag)
    }
    if (this.statuses?.length === 0) selectedTags.append(text('请选择状态', true))
    const toggle = button(
      '',
      () => {
        this.expanded = !this.expanded
        if (this.expanded && this.catalog === null) this.loadStatuses()
        else this.render()
      },
      this.busy
    )
    toggle.classList.add('status-toggle')
    toggle.append(arrowIcon('filter-arrow'))
    toggle.setAttribute('aria-label', this.expanded ? '收起状态选项' : '展开状态选项')
    toggle.setAttribute('aria-expanded', String(this.expanded))
    tags.append(toggle)
    tags.addEventListener('click', (event) => {
      // Nested buttons keep their own action; the rest of the field toggles the picker.
      if (event.target instanceof Element && !event.target.closest('button')) toggle.click()
    })
    const picker = stack(el('p', 'filter-label', icon('filter'), '状态筛选'), tags)
    if (this.expanded) {
      const options = [...new Set((this.catalog ?? []).map((s) => s.name))]
      const choices = el(
        'div',
        'stack catalog',
        ...options.map((name) =>
          check(
            '状态：' + name,
            this.statuses === null || this.statuses.includes(name),
            (checked) => {
              const current = this.statuses ?? options
              this.statuses = checked
                ? [...new Set([...current, name])]
                : current.filter((s) => s !== name)
              this.resetBugList()
            }
          )
        )
      )
      picker.append(
        card(
          '缺陷状态',
          text('只列缺陷类型配置，不是团队所有工作项状态。', true),
          button(
            this.catalog === null ? '重试读取缺陷状态' : '刷新缺陷状态',
            () => this.loadStatuses(),
            this.busy || !this.team || !this.status?.ones.connected
          ),
          this.catalog === null
            ? text(this.busy ? '正在读取缺陷状态…' : '状态读取未完成，请重试。', true)
            : stack(
                check('全部状态', this.statuses === null, (v) => {
                  this.statuses = v ? null : ['待处理', '重新打开', '修复中']
                  this.resetBugList()
                }),
                choices
              ),
          row(
            button('恢复默认状态', () => {
              this.statuses = ['待处理', '重新打开', '修复中']
              this.resetBugList()
            }),
            button('清空状态', () => {
              this.statuses = []
              this.resetBugList()
            })
          )
        )
      )
    }
    const headings = ['编号', '标题', '状态', '所属项目', '创建者'].map((label) => {
      const heading = el('th', '', label)
      heading.scope = 'col'
      return heading
    })
    const items = el('div', 'bug-items',
      el('table', 'bug-table',
        el('caption', 'sr-only', '我的 Bug 列表'),
        el('thead', '', el('tr', '', ...headings)),
        el('tbody', '', ...list.map((task) => {
          const item = button('', () => this.openDetail(task), this.busy, 'bug-item')
          item.setAttribute('aria-label', `查看 Bug #${task.number} ${task.name} 的详情`)
          item.append(el('span', 'bug-item-title', task.name))
          item.title = task.name
          const status = el('span', 'bug-table-status', el('span', 'status-dot'), task.status.name)
          status.dataset.status = task.status.name
          const project = el('td', 'bug-table-project', task.project.name)
          project.title = task.project.name
          const record = el('tr', 'bug-table-row',
            el('td', 'bug-table-number', `#${task.number}`),
            el('td', 'bug-table-title', item),
            el('td', '', status),
            project,
            el('td', 'bug-table-creator', task.creator?.name ?? '—'))
          record.dataset.status = task.status.name
          record.setAttribute('aria-disabled', String(this.busy))
          // 单一详情入口：鼠标可点击整行，键盘使用原生按钮，避免冒泡重复打开。
          record.addEventListener('click', (event) => {
            if (!item.contains(event.target as Node) && !item.disabled) item.click()
          })
          return record
        }))
      ))
    items.tabIndex = 0
    items.setAttribute('role', 'region')
    items.setAttribute('aria-label', '缺陷表格，可横向滚动查看全部列')
    const projectFilter = select(
      '项目筛选',
      this.project,
      [{ value: 'all', label: '全部项目' }, ...projects.values()],
      (value) => {
        this.project = value
        this.projectName = projects.get(value)?.label ?? ''
        this.resetBugList()
      }
    )
    projectFilter.classList.add('compact-project-filter')
    projectFilter.querySelector('label')?.classList.add('sr-only')
    const projectField = projectFilter.querySelector('select')!
    projectField.title = this.project === 'all' ? '全部项目' : this.projectName
    const projectDisplay = el('span', 'project-filter-display',
      this.project === 'all' ? '项目' : this.projectName,
      icon('chevrons'))
    projectDisplay.setAttribute('aria-hidden', 'true')
    projectFilter.append(projectDisplay)
    const refresh = button('', () => this.loadBugs(),
      this.busy || this.bugLoading || !this.status?.ones.connected || !this.team,
      'refresh-bugs')
    refresh.setAttribute('aria-label', '刷新缺陷')
    refresh.title = this.bugLoading ? '正在刷新缺陷' : '刷新缺陷'
    refresh.append(icon('sync'))
    refresh.classList.toggle('is-syncing', this.bugLoading)
    refresh.setAttribute('aria-busy', String(this.bugLoading))
    const filters = el('section', 'stack filter-card',
      el('div', 'row bug-actions', projectFilter, refresh),
      this.status?.ones.connected && !this.team
        ? notice('请在登录页选择 ONES 团队；多团队账号不默选。')
        : null,
      this.bugError ? notice(this.bugError + ' 本次结果不完整。', true) : null,
      picker
    )
    const footerRefresh = button('刷新', () => this.loadBugs(),
      this.busy || this.bugLoading || !this.status?.ones.connected || !this.team, 'footer-refresh')
    footerRefresh.prepend(icon('sync'))
    const total = el('p', 'muted list-total', `已显示 ${filtered.length} 条`)
    total.title = total.textContent ?? ''
    return el('div', 'stack bug-workspace',
      filters,
      auto.element,
      list.length
        ? items
        : text(
            this.bugLoading
              ? ''
              : this.bugError
                ? '缺陷读取失败，不代表没有缺陷'
                : !this.status?.ones.connected
                  ? '登录 ONES 后自动读取缺陷'
                  : '已读取数据中无匹配缺陷',
            true
          ),
      el('footer', 'row bug-footer',
        footerRefresh,
        total,
        el('p', 'muted bug-list-end', this.bugError ? '读取未完成' : this.statuses?.length === 0 ? '请选择状态' : this.bugLoading ? '正在加载…' : this.next !== null ? '向下滚动继续加载' : this.bugLoaded ? '已全部加载' : '')
      ),
      this.bugError && this.next !== null
        ? button('重试读取', () => this.loadMoreBugs(), this.busy || this.bugLoading)
        : null
    )
  }
  render(scroll = window.scrollY): void {
    if (this.disposed) return
    const active = document.activeElement,
      focusId = active instanceof HTMLElement ? active.id : ''
    const selection =
      active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
        ? [active.selectionStart, active.selectionEnd]
        : null
    const horizontalScroll = this.root.querySelector('.bug-workspace .bug-items')?.scrollLeft ?? this.bugHorizontalScroll
    const nav = el('nav', 'workbench-tabs')
    nav.setAttribute('aria-label', '工作台功能')
    nav.setAttribute('role', 'tablist')
    for (const [value, label] of [
      ['bugs', '我的 Bug'],
      ['implementation', '实施'],
      ['hours', '考勤工时'],
      ['settings', '登录']
    ]) {
      const tab = button(label, () => this.changeTab(value), this.busy)
      tab.prepend(icon(value))
      tab.setAttribute('role', 'tab')
      tab.setAttribute('aria-selected', String(value === this.tab))
      nav.append(tab)
    }
    const content =
      this.tab === 'bugs'
        ? this.bugList()
        : this.tab === 'settings'
          ? this.settings()
          : this.tab === 'hours'
            ? this.hours.render()
            : (this.detail?.element ?? this.implementation?.element ?? text('请选择团队后点击“实施”查看执行记录。', true))
    this.root.classList.add('workbench')
    const connection = (site: Site, label: string) => el('span',
      'connection-badge' + (this.status?.[site].connected ? ' connected' : ''),
      icon('shield'), label + (this.status?.[site].connected ? ' 已认证' : ' 未登录'))
    this.root.replaceChildren(
      el('header', 'workbench-header',
        el('div', 'planet-scene', el('span', 'planet'), el('span', 'orbit')),
        el('div', 'brand-row',
          el('div', 'brand-mark', icon('implementation')),
          stack(
            row(el('h1', '', 'ONES 工作台'), el('span', 'preview-badge', '开发预览')),
            text('从问题到实施，从考勤到工时', true)
          )
        ),
        el('div', 'row connections', connection('ones', 'ONES'), connection('coho', 'Coho'))
      ),
      nav,
      ...(this.busy
        ? [
            row(
              notice('正在处理，请勿重复提交'),
              button('取消当前请求', () => this.cancel())
            )
          ]
        : []),
      ...(this.error ? [notice(this.error, true)] : []),
      ...(this.info ? [notice(this.info)] : []),
      content
    )
    if (focusId) {
      const field = document.getElementById(focusId)
      field?.focus({ preventScroll: true })
      if (
        selection &&
        (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) &&
        selection[0] !== null
      )
        try {
          field.setSelectionRange(selection[0], selection[1])
        } catch {}
    }
    window.scrollTo(0, scroll)
    if (this.tab === 'bugs') {
      const region = this.root.querySelector('.bug-items')
      if (region) region.scrollLeft = horizontalScroll
      const workspace = this.root.querySelector('.bug-workspace')
      workspace?.setAttribute('aria-busy', String(this.bugLoading))
      this.observeBugEnd()
    }
  }
  dispose(): void {
    this.hours.leave()
    window.removeEventListener('focus', this.onResume)
    document.removeEventListener('visibilitychange', this.onResume)
    window.removeEventListener('workbench-auth-invalid', this.onAuthInvalid)
    this.implementation?.dispose()
    this.disposed = true
    this.epoch++
    this.controller?.abort()
    this.cancelBugs()
    this.detail?.dispose()
    this.passwords = { ones: '', coho: '' }
    this.root.querySelectorAll<HTMLInputElement>('input[type=password]').forEach((input) => {
      input.value = ''
    })
  }
}
const root = document.getElementById('app')
if (root) {
  const app = new WorkbenchUI(root)
  window.addEventListener('pagehide', () => app.dispose(), { once: true })
}
