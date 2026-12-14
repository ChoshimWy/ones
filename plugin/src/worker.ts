import { HoursAcceptance } from './hours-acceptance.ts'
import { HoursCache } from './hours-cache.ts'
import { privateDataRoot } from './private-files.ts'
import { join } from 'node:path'
import { dispatchAutoRepair } from './auto-dispatch.ts'
import { AutoRepair } from './auto-repair.ts'
import { RepairActions } from './repair-actions.ts'
import { StatusWorkflow } from './status-update.ts'
import { FocusedProject } from './adapters/focused-project.ts'
import type { OrcaWorkerApi } from 'orca/worker'
import { OrcaCli } from './adapters/orca-cli.ts'
import { RepairWorkflow } from './repair.ts'
import { Workbench } from './service.ts'
import { safeFailure } from './domain/model.ts'
import type { AutoRepairStatus } from './domain/auto-repair.ts'
import type { Answer } from './protocol.ts'

let autoRepair: AutoRepair | undefined

export default function activate(orca: OrcaWorkerApi): void {
  const service = new Workbench({
    hoursCache: new HoursCache(join(privateDataRoot(), 'hours-cache')),
    store: { get: key => orca.storage.get(key), set: (key, value) => orca.storage.set(key, value as never), delete: key => orca.storage.delete(key) },
    vault: orca.secrets,
    protection: async () => (await orca.host.call('secrets.protection')).status === 'os-keyring',
    // 2026-11-12: macOS single live write/readback + targeted batch/UI evidence.
    // 2026-11-20: Windows 77-day / 167-entry live write with per-day readback.
    // Each write still requires a fresh confirmed preview and durable recovery ledger.
    writesVerified: process.platform === 'darwin' || process.platform === 'win32',
    consumeHoursAcceptance: grant => new HoursAcceptance(join(privateDataRoot(), 'hours-acceptance')).consume(grant)
  })
  const answer = async <T>(action: () => Promise<T>): Promise<Answer<T>> => {
    try { return { ok: true, value: await action() } }
    catch (error) { return { ok: false, error: safeFailure(error) } }
  }
  const store = {
    get: (key: string) => orca.storage.get(key),
    set: (key: string, value: unknown) => orca.storage.set(key, value as never),
    delete: (key: string) => orca.storage.delete(key)
  }
  const cli = new OrcaCli()
  const queueCli = cli.locally()
  const repair = new RepairWorkflow(service, store, cli, undefined, undefined, queueCli)
  // 手动与后台共用已验证的状态流程和启动账本，不另外授权工时或描述写入。
  const transitions = new StatusWorkflow(detailId => service.transitionContext(detailId), undefined, true, async detailId => (await repair.result(detailId))?.report)
  const repairActions = new RepairActions(repair, transitions)
  const statusBar = async (status: AutoRepairStatus): Promise<void> => {
    const config = status.config
    const preview = config?.mode !== 'execute'
    const capacityScope = config?.projectId === 'all' ? '本机' : '所选 Orca 项目'
    const text = status.accessWait
      ? status.accessWait === 'login' ? '自动修复 等待登录' : '自动修复 等待复查'
      : !config?.enabled
      ? config?.pausedReason ? '自动修复 暂停' : '自动修复 未启用'
      : `${preview ? '队列预览' : '自动修复'} ${status.sessionsKnown ? status.working : '—'}/${config.concurrency}`
    const tone = status.accessWait ? 'warning' : config?.enabled
      ? status.sessionsKnown && !status.atCapacity ? 'accent' : 'warning'
      : config?.pausedReason ? 'warning' : 'neutral'
    const tooltip = status.accessWait ? status.lastError : !config?.enabled
      ? config?.pausedReason || '自动修复队列未启用；打开 ONES 工作台设置。'
      : status.sessionsKnown
        ? `${capacityScope}正在执行 ${status.working} 个 Agent，上限 ${config.concurrency}；${preview ? '只读预览' : status.atCapacity ? '暂不派发' : '自动派发已启用'}。`
        : preview ? `无法确认${capacityScope}正在执行的 Agent 数；只读预览。` : `无法确认${capacityScope}的 Agent 容量，暂不派发。`
    await orca.host.call('statusBar.update', { id: 'auto-repair', text, tone, tooltip }).catch(() => {})
  }
  autoRepair = new AutoRepair({
    dispatch: input => dispatchAutoRepair(service, repairActions, input),
    listContext: (team, scope) => service.repairListContext(team, undefined, scope),
    scopeContext: (team, signal, local) => service.autoRepairScopeContext(team, signal, local),
    launchState: (scope, taskId) => repair.previewLaunchState(scope, taskId),
    projects: () => queueCli.projects(),
    installedAgents: () => queueCli.installedAgents(),
    sessions: () => cli.sessions(),
    liveTerminalPane: handle => cli.liveTerminalPane(handle),
    workspaceProject: id => queueCli.capacityProjectForWorkspace(id),
    store,
    onStatus: status => { void statusBar(status) },
    onAccessFailure: (stage, code) => { console.warn('[auto-repair] ONES access', { stage, code }) }
  })
  orca.panels.handle('bugs.businessOptions', input => answer(() => transitions.businessOptions(input.detailId,'已修复')))
  orca.panels.handle('bugs.businessPreview', input => answer(() => transitions.businessPreview({...input,goal:'已修复'})))
  orca.panels.handle('bugs.businessSubmit', input => answer(() => transitions.businessSubmit(input.previewId,input.confirmed)))
  orca.panels.handle('repair.result', input => answer(() => repair.result(input.detailId)))
  orca.panels.handle('repair.previewStart', input => answer(() => repairActions.preview(input)))
  orca.panels.handle('bugs.transitionReconcile', input => answer(() => transitions.reconcile(input.detailId, input.operationId)))
  const focusedProject = new FocusedProject({
    context: () => orca.host.call('workspace.readContext'),
    list: () => orca.host.call('workspace.list')
  })
  orca.panels.handle('bugs.projectFilter', input => answer(async () =>
    service.projectFilter(input.team, await focusedProject.current(), input.projects)))
  orca.panels.handle('repair.cache', (input, context) => answer(async () => repair.cached(await service.repairCacheContext(input.team, context.signal))))
  orca.panels.handle('repair.sync', (input, context) => answer(async () => repair.sync(await service.repairCacheContext(input.team, context.signal), () => service.repairListContext(input.team))))
  orca.panels.handle('repair.inspectRestart', input => answer(() => repair.inspectRestart(input.detailId)))
  orca.panels.handle('repair.restart', input => answer(() => repairActions.restart(input)))
  orca.panels.handle('repair.history', input => answer(() => repair.history(input.detailId)))
  orca.panels.handle('repair.read', input => answer(() => repair.read(input.detailId)))
  orca.panels.handle('repair.prepare', input => answer(() => repairActions.prepare(input.detailId)))
  orca.panels.handle('repair.agents', input => answer(() => repairActions.agents(input)))
  orca.panels.handle('repair.start', input => answer(() => repairActions.start(input.previewId,input.confirmed)))
  orca.panels.handle('status', () => answer(() => service.status()))
  orca.panels.handle('auto.status', input => answer(() => autoRepair!.status(input.team)))
  orca.panels.handle('auto.agents', () => answer(() => queueCli.installedAgents()))
  orca.panels.handle('auto.tick', input => answer(() => autoRepair!.requestScan(input.team)))
  orca.panels.handle('auto.configure', (input, context) => answer(() => autoRepair!.configure(input, context.signal)))
  orca.panels.handle('auto.pause', input => answer(() => autoRepair!.pause(input.reason, input.team)))
  orca.panels.handle('auto.acknowledgeCapacity', input => answer(() => autoRepair!.acknowledgeCapacity(input.team, input.token)))
  orca.panels.handle('auto.resume', input => answer(() => autoRepair!.resume(input.team)))
  orca.panels.handle('auth.login', (input, context) => answer(async () => {
    const status = await service.login(input, context.signal)
    if (input.site === 'ones') await autoRepair?.syncAccount().catch(() => {})
    return status
  }))
  orca.panels.handle('auth.forget', input => answer(() => service.forgetLogin(input.site)))
  orca.panels.handle('auth.logout', input => answer(async () => {
    const logout = service.logout(input.site)
    const revoke = input.site === 'ones' ? autoRepair?.revokeAccess('已退出 ONES，请重新登录后启用队列。') : undefined
    const [result] = await Promise.all([logout, revoke])
    return result
  }))
  orca.panels.handle('bugs.statuses', (input, context) => answer(() => service.bugStatuses(input.team, context.signal)))
  orca.panels.handle('bugs.list', (input, context) => answer(() => service.bugs(input.team, input.after, context.signal)))
  orca.panels.handle('bugs.detail', (input, context) => answer(() => service.bugDetail(input.team, input.taskId, context.signal, input.requestId)))
  orca.panels.handle('bugs.comments', (input, context) => answer(() => service.detailComments(input.detailId, input.before, context.signal)))
  orca.panels.handle('bugs.attachments', (input, context) => answer(() => service.detailAttachments(input.detailId, input.before, context.signal)))
  orca.panels.handle('bugs.media', (input, context) => answer(() => service.detailMedia(input.detailId, input.resourceId, input.offset, context.signal)))
  orca.panels.handle('bugs.close', input => answer(async () => { service.closeDetail(input.detailId); return {closed:true as const} }))
  orca.panels.handle('tasks.list', (input, context) => answer(() => service.tasks(input.team, input.after, context.signal)))
  orca.panels.handle('tasks.brief', (input, context) => answer(() => service.brief(input.team, input.taskId, context.signal)))
  orca.panels.handle('hours.yearCache', input => answer(() => service.cachedHoursYear(input.team)))
  orca.panels.handle('hours.tasksCache', input => answer(() => service.cachedHoursTasks(input.team)))
  orca.panels.handle('hours.tasksSync', (input, context) => answer(() => service.syncHoursTasks(input.team, context.signal)))
  orca.panels.handle('hours.batchPreview', (input, context) => answer(() => service.previewHoursBatch(input.team, input.rows, context.signal)))
  orca.panels.handle('hours.batchSubmit', input => answer(() => service.submitHoursBatch(input.previewId, input.confirmed, input.team)))
  orca.panels.handle('hours.batchResult', input => answer(() => service.hoursBatchResult(input.team)))
  orca.panels.handle('hours.cache', input => answer(() => service.cachedHours(input.team, input.month)))
  orca.panels.handle('hours.scan', (input, context) => answer(() => service.scanHours(input, context.signal)))
  orca.panels.handle('day.read', (input, context) => answer(() => service.readDay(input, context.signal)))
  orca.panels.handle('hours.preview', (input, context) => answer(() => service.makePreview(input, context.signal)))
  orca.panels.handle('hours.acceptanceSubmit', input => answer(() => service.submitAcceptance(input.previewId, input.confirmed)))
  orca.panels.handle('hours.submit', input => answer(() => service.submit(input.previewId, input.confirmed)))
  orca.panels.handle('draft.save', input => answer(() => service.saveDraft(input)))
  orca.panels.handle('draft.load', () => answer(() => service.loadDraft()))
  orca.commands.register('onesWorkbench.autoToggle', async () => {
    try {
      const current = await autoRepair!.status(undefined, true)
      if (!current.config) return '请先在 ONES 工作台「我的 Bug」中启用自动修复队列。'
      const next = current.config.enabled ? await autoRepair!.pause() : await autoRepair!.resume(current.config.team)
      void autoRepair!.status(undefined, true).then(statusBar).catch(() => {})
      return next.config?.enabled ? (next.config.mode === 'preview' ? '队列预览已继续。' : '自动修复已继续。') : '自动修复已暂停。'
    } catch (error) {
      return safeFailure(error).message
    }
  })
  void autoRepair.start().catch(() => {})
}

export function deactivate(): void {
  autoRepair?.stop()
  autoRepair = undefined
}
