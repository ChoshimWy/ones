import { randomUUID } from 'node:crypto'
import { agentState } from './domain/auto-repair.ts'
import { requireThat } from './domain/model.ts'
import type { LaunchReceipt } from './adapters/orca-cli.ts'

type Store = { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
type Inventory = { sessions: { state: string; orcaSessionId?: string }[]; truncated: boolean }
const KEY = 'auto-repair.capacity.v1'
// CLI 可用裸聊天 ID 或带命名空间的 Orca 会话 ID；不以标题或终端 handle 猜测。
const chatId = (id: string) => id.replace(/^orca_session_id:/, '')

/// 只记本 Worker 尚未在宿主清单中看到的一次启动，不复制按 Bug 的执行账本。
/// 先占位再启动：重启、终端降级、CLI 回执丢失均不能把未知占用当成零。
export class AutoCapacity {
  constructor(private store: Store, private sessions: () => Promise<Inventory>) {}

  async token(): Promise<string | undefined> {
    const raw = await this.store.get(KEY)
    if (raw == null) return
    const { token } = raw as { token?: unknown }
    requireThat(typeof token === 'string' && token.length > 0, 'storage', '自动派发占用记录异常，请先核实宿主会话。')
    return token
  }

  async acknowledge(token: string) {
    requireThat(token && token === await this.token(), 'stale', '待核对的启动已变化，请刷新。')
    await this.store.set(KEY, null)
  }

  async check(limit: number, own?: string) {
    const { sessions, truncated } = await this.sessions()
    requireThat(!truncated, 'partial', 'Orca Agent 会话列表不完整。')
    const working = sessions.filter(row => agentState(row.state) === 'working').length
    const raw = await this.store.get(KEY)
    if (own) {
      requireThat(raw && (raw as { token?: string }).token === own, 'capacity', '自动派发预留容量已变化。')
    } else if (raw != null) {
      const hold = raw as { token?: string; sessionId?: string }
      requireThat(hold.token && hold.sessionId && sessions.some(s => s.orcaSessionId && chatId(s.orcaSessionId) === chatId(hold.sessionId!)),
        'capacity', '上次启动尚未在 Orca 会话清单中确认，已停止继续派发。')
      await this.store.set(KEY, null)
    }
    requireThat(working < limit, 'capacity', 'Orca 正在执行的 Agent 已满，等待下次检查。')
  }

  async reserve() {
    const token = randomUUID()
    await this.store.set(KEY, { token })
    return token
  }

  async record(token: string, receipt: LaunchReceipt) {
    if (receipt.state === 'sent' && receipt.sessionId) {
      await this.store.set(KEY, { token, sessionId: receipt.sessionId })
    }
  }
}
