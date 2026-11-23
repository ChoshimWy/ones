import { record, requireThat } from './model.ts'

/// 只描述受管任务与测试输入；不能由回执指定读取根目录或判定通过。
export type ManagedEvidence = { kind: 'apple_selected_test'; runId: string; sourceDigest: string }
export const managedEvidenceExample: ManagedEvidence = { kind:'apple_selected_test',runId:'00000000000000000001',sourceDigest:'a'.repeat(64) }
/// 固定路径白名单；tests.json 核对分类，不能代替执行证据和整次测试统计。
export const managedEvidenceFiles: readonly string[] = ['evidence.json','test-summary.json','tests.json','result.xcresult']
export const evidenceReasons = {
  binding: '未提供有效的受管任务与测试源码身份，请填写 validation.managedEvidence。',
  references: '证据引用不完整、重复、跨任务或不属于受管目录。',
  unreadable: '受管证据文件不可安全读取，请检查文件是否存在、权限及是否正在变化。',
  malformed: '受管证据文件格式无效。',
  source: '回执与测试源码身份不一致，或测试前后源码发生变化。',
  execution: '受管任务不是完整成功的真实定向测试。',
  counts: '整次测试统计不完整、未全部通过或实际单元测试计数与回执不一致。',
  selection: '实际执行测试与选择范围或统计数量不一致。',
  classification: '受管明细无法为每项已执行测试证明唯一的单元测试或 UI 测试归属及成功结果。',
  no_unit_tests: '此受管任务没有执行单元测试，UI 测试不能用于单元测试验收。',
} as const
export type EvidenceReason = keyof typeof evidenceReasons
export function requireEvidence(condition: unknown, reason: EvidenceReason): asserts condition {
  requireThat(condition, `evidence_${reason}`, evidenceReasons[reason])
}
/// 通用 tests.json 文件名本身不代表受管证据；由固定受管目录命名空间识别。
export function managedEvidenceReferences(values: string[]): string[] {
  return values.filter(value => value.includes('/data/apple/') || value.startsWith('data/apple/') || value.endsWith('/evidence.json') || value.endsWith('/test-summary.json'))
}
export function parseManagedEvidence(value: unknown): ManagedEvidence {
  requireEvidence(!!value && typeof value === 'object' && !Array.isArray(value), 'binding')
  const input = value as Record<string, unknown>
  requireEvidence(Object.keys(input).sort().join(',') === 'kind,runId,sourceDigest'
    && input.kind === 'apple_selected_test'
    && typeof input.runId === 'string' && /^[0-9]{20}$/.test(input.runId)
    && typeof input.sourceDigest === 'string' && /^[a-f0-9]{64}$/.test(input.sourceDigest), 'binding')
  return {kind:'apple_selected_test',runId:input.runId as string,sourceDigest:input.sourceDigest as string}
}

/// Worker 已识别的容器与元数据节点；它们本身不是测试用例。
const nonTestNodes = new Set([
  'Test Plan', 'Device', 'Test Plan Configuration', 'Attachment',
  'Source Code Reference', 'Expression', 'Test Value', 'Runtime Warning',
])

/// 归类只来自受管节点的 bundle 类型，bundle 名称仅用于与执行身份对齐。
type TestBundle = { name: string; unit: boolean }

/// 对齐 Worker 的具体用例标识：支持完整/相对标识，缺标识时使用明确的 bundle、suite 与 case ancestry。
function managedCaseIdentity(node: Record<string, unknown>, bundle: TestBundle, suites: readonly string[]): string {
  const id = node.nodeIdentifier
  requireEvidence(id === undefined || typeof id === 'string', 'classification')
  let identity: string
  if (typeof id === 'string' && id.length > 0) {
    identity = id.split('/').length === 2 ? bundle.name + '/' + id : id
  } else {
    requireEvidence(suites.length === 1 && typeof node.name === 'string' && !!node.name && !node.name.includes('/'), 'classification')
    identity = [bundle.name, suites[0], node.name].join('/')
  }
  // 只去掉明确的空参数后缀，不丢弃模块名、其它参数或标识片段。
  if (identity.endsWith('()')) identity = identity.slice(0, -2)
  requireEvidence(identity.startsWith(bundle.name + '/') && /^[A-Za-z0-9_][A-Za-z0-9_. -]*\/[A-Za-z0-9_][A-Za-z0-9_. -]*\/[A-Za-z0-9_][A-Za-z0-9_. -]*$/.test(identity), 'classification')
  return identity
}

/// 核对每个已执行用例都恰好有一条成功的明细；返回只用于验收的单元测试子集大小。
export function managedUnitTestCount(detail: unknown, actual: ReadonlySet<string>): number {
  const seen = new Set<string>()
  const bundles = new Map<string, boolean>()
  let units = 0

  /// 以 bundle ancestry 传递归属，深度超限、结构不明、失败或重复执行都不可投影。
  function visit(nodes: unknown, bundle?: TestBundle, suites: readonly string[] = [], inCase = false, depth = 0): void {
    requireEvidence(Array.isArray(nodes) && depth <= 64, 'classification')
    for (const input of nodes) {
      const node = record(input)
      const type = node.nodeType
      let childBundle = bundle, childSuites = suites, childInCase = inCase
      switch (type) {
        case 'Unit test bundle':
        case 'UI test bundle': {
          requireEvidence(!bundle && !inCase && typeof node.name === 'string', 'classification')
          const name = node.name.endsWith('.xctest') ? node.name.slice(0, -7) : node.name
          requireEvidence(!!name && !name.includes('/'), 'classification')
          const unit = type === 'Unit test bundle'
          requireEvidence(!bundles.has(name) || bundles.get(name) === unit, 'classification')
          bundles.set(name, unit)
          childBundle = {name, unit}
          childSuites = []
          break
        }
        case 'Test Suite':
          requireEvidence(!inCase && typeof node.name === 'string' && !!node.name && !node.name.includes('/'), 'classification')
          childSuites = [...suites, node.name]
          break
        case 'Test Case': {
          requireEvidence(bundle && !inCase && node.result === 'Passed', 'classification')
          const identity = managedCaseIdentity(node, bundle, suites)
          requireEvidence(actual.has(identity) && !seen.has(identity), 'classification')
          seen.add(identity)
          if (bundle.unit) units++
          childInCase = true
          break
        }
        default:
          requireEvidence(typeof type === 'string' && nonTestNodes.has(type), 'classification')
      }

      if (type === 'Test Plan' || type === 'Test Suite' || type === 'Unit test bundle' || type === 'UI test bundle') {
        requireEvidence(node.result === undefined || node.result === 'Passed', 'classification')
      }
      if (node.children !== undefined) visit(node.children, childBundle, childSuites, childInCase, depth + 1)
    }
  }

  visit(record(detail).testNodes)
  requireEvidence(seen.size === actual.size, 'classification')
  return units
}
