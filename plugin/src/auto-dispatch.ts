import type { AutoDispatchInput } from './auto-repair.ts'
import { inAutoRepairScope } from './domain/auto-repair.ts'
import { requireThat } from './domain/model.ts'
import type { RepairActions } from './repair-actions.ts'
import type { Workbench } from './service.ts'

/// 为本轮候选借用独立详情。退出时只释放后台资源，不影响前台详情。
export async function dispatchAutoRepair(
  service: Pick<Workbench, 'openAutoRepairDetail'>,
  actions: Pick<RepairActions, 'startAutomatic'>,
  input: AutoDispatchInput
) {
  input.check()
  requireThat(input.config.mode === 'execute' && input.config.enabled && inAutoRepairScope(input.task, input.config),
    'scope', '此 Bug 不属于已授权的自动修复范围。')
  const detail = await service.openAutoRepairDetail(input.config.team, input.scope, input.task, input.check)
  try {
    return await actions.startAutomatic(detail.detailId, {
      agentId: input.config.agentId, check: input.check, beforeStart: input.beforeStart, beforeLaunch: input.beforeLaunch
    }, task => {
      input.check()
      requireThat(task.id === input.task.id && task.project.id === input.task.project.id &&
        task.issueType.id === input.task.issueType.id && task.status.id === input.task.status.id && inAutoRepairScope(task, input.config),
        'scope', 'Bug 已不属于本轮自动修复候选，请重新扫描。')
    })
  } finally {
    detail.dispose()
  }
}
