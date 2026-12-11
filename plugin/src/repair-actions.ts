import { randomUUID } from 'node:crypto'
import { requireThat, type Task } from './domain/model.ts'
import type { AutomaticRepairGuard, RepairWorkflow } from './repair.ts'
import type { StatusWorkflow, BusinessPreview } from './status-update.ts'
/// 执行意图绑定一次完整状态路径和实际本地项目，不保存业务明文包。
type RepairActionPlan = {
  input: { preparationId: string; projectId: string; agent: string }
  target: Awaited<ReturnType<RepairWorkflow['preflight']>>['target']
  status: BusinessPreview
}

/// 协调一次业务确认；不拥有第二份状态账本或防重锁。
export class RepairActions {
  /// 仅保存未确认预览，持久结果仍归 StatusJournal 和修复启动账本。
  private plans = new Map<string, RepairActionPlan>()
  constructor(private repair: RepairWorkflow, private statuses: StatusWorkflow) {}
  async restart(input: Parameters<RepairWorkflow['restart']>[0]) {
    return this.repair.restart(input, async detailId => {
      const status = await this.statuses.businessOptions(detailId, '修复中')
      requireThat(status.snapshot.task.status.name === '修复中' && status.route.length === 0, 'stale', 'Bug 状态已变化，请先核对状态；重新执行不会更新 ONES。')
      requireThat(!status.operation || status.operation.state === 'verified', 'pending', '已有状态结果待核实，请先核对状态操作，不能重新执行。')
    })
  }
  /// 一次展示整条状态路径和所有必填字段，旧启动记录仍阻止重复创建聊天。
  async prepare(detailId: string) {
    const preparation = await this.repair.prepare(detailId)
    return {...preparation,status:preparation.existing ? null : await this.statuses.businessOptions(detailId,'修复中')}
  }
  /// 只读透传该目标所在主机当前可启动的 Agent 清单。
  agents(input: Parameters<RepairWorkflow['agents']>[0]) {
    return this.repair.agents(input)
  }
  /// 先预检项目 CLI，再验证整条状态路径；此阶段不写 ONES。
  async preview(input: {preparationId:string;projectId:string;agent:string;fields:Record<string,Record<string,string>>}) {
    const context = await this.repair.preflight(input)
    const status = await this.statuses.businessPreview({detailId:context.detailId,goal:'修复中',fields:input.fields,comment:null})
    requireThat(status.task.id===context.task.id,'identity','修复与状态目标不一致。')
    for (const [key,plan] of this.plans) if (plan.status.expiresAt <= Date.now()) this.plans.delete(key)
    requireThat(this.plans.size<50,'busy','待确认修复过多。')
    const id = randomUUID()
    this.plans.set(id,{input:{preparationId:input.preparationId,projectId:input.projectId,agent:input.agent},target:context.target,status})
    return {id,status,projectName:context.target.name}
  }
  /// 明确确认后先逐步流转；未知结果零 Agent 启动，远端成功不自动回滚。
  async start(id: string, confirmed: boolean) {
    requireThat(confirmed===true,'confirm','请确认开始修复并更新状态。')
    const plan = this.plans.get(id)
    requireThat(plan && plan.status.expiresAt>Date.now(),'stale','开始修复预览已失效，请重新预览。')
    this.plans.delete(id)
    return this.execute(plan)
  }
  /// 后台授权仅用于既有项目映射和当前字段；未满足完整预检时不执行状态路径。
  async startAutomatic(detailId: string, guard: AutomaticRepairGuard, checkCandidate: (task: Task) => void) {
    guard.check()
    const preparation = await this.repair.prepare(detailId, true)
    let status: BusinessPreview | undefined
    try {
      requireThat(preparation.mapping.kind === 'mapped', 'scope', '项目没有唯一可靠的 Orca 映射。')
      const projectId = preparation.mapping.project.id
      const { target, agent } = await this.repair.automaticPreflight(preparation.id, projectId, guard.agentId)
      guard.check()
      status = await this.statuses.businessPreview({ detailId, goal: '修复中', fields: {}, comment: null }, checkCandidate)
      guard.check()
      return await this.execute({ input: { preparationId: preparation.id, projectId, agent }, target, status }, guard)
    } finally {
      this.repair.discardPreparation(preparation.id)
      if (status) this.statuses.discardBusinessPreview(status.id)
    }
  }
  /// 人工与后台都等待完整状态路径回读，未知结果不允许继续发送 Agent。
  private async execute(plan: RepairActionPlan, automatic?: AutomaticRepairGuard) {
    return this.repair.start({...plan.input,confirmed:true},{target:plan.target,targetStatus:plan.status.route.at(-1)?.step.target.id ?? plan.status.task.status.id,...(automatic ? { automatic } : {}),beforeCollect:async()=>{
      automatic?.check()
      const result = await this.statuses.businessSubmit(plan.status.id,true,'修复中')
      requireThat(result.state==='verified','pending','状态更新结果待核实，尚未启动 Agent。请先核对状态操作，不要重复提交。')
    }})
  }
}
