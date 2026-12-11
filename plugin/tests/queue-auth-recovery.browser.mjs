import assert from 'node:assert/strict'

// The scheduler tests cover renewal and account ownership. Here exercise the
// panel with the scheduler's redacted waiting response, then its recovered one.
export function installQueueAuthRecovery(handlers) {
  const status = handlers.get('auto.status')
  let checks = 0
  const read = async (...args) => {
    const { value } = await status(...args)
    const running = { ...value, mode: 'execute', config: { ...value.config, enabled: true, mode: 'execute', pausedReason: '' } }
    if (checks >= 2) return { ok: true, value: running }
    return { ok: true, value: { ...running, accessWait: 'retry', canPause: true,
      config: checks === 0 ? null : running.config, items: [], queued: 0, matched: 0,
      coverage: 'stale', lastScanAt: null, lastError: checks === 1 ? '重新检查未完成' : '' } }
  }
  handlers.set('auto.status', read)
  handlers.set('auto.tick', (...args) => {
    assert.equal(args[0].team, 'team')
    checks++
    return read(...args)
  })
}

export async function exerciseQueueAuthRecovery({ page, screenshot }) {
  const panel = page.locator('.auto-repair')
  const badge = panel.locator('.auto-repair-badge')
  await panel.getByText('等待重新检查', { exact: true }).waitFor()
  assert.equal(await badge.getAttribute('data-state'), 'paused')
  assert.deepEqual((await panel.locator('.auto-repair-metric strong').allTextContents()).slice(1), ['—', '—', '—'])
  assert.equal(await panel.locator('.auto-repair-dot.is-running, .auto-repair-row').count(), 0)
  assert.equal(await panel.getByRole('button', { name: '启用自动修复' }).count(), 0)
  assert.equal(await panel.getByRole('button', { name: '暂停自动修复' }).isEnabled(), true)
  await screenshot('queue-waiting', 'light', 460)
  await panel.getByRole('button', { name: '立即检查' }).click()
  await panel.getByText('重新检查未完成', { exact: true }).waitFor()
  assert.equal(await badge.innerText(), '等待重新检查')
  assert.equal(await panel.locator('.auto-repair-dot.is-running, .auto-repair-row').count(), 0)
  await panel.getByRole('button', { name: '立即检查' }).click()
  await panel.getByText('自动修复运行中', { exact: true }).waitFor()
  assert.equal(await badge.getAttribute('data-state'), 'running')
  assert.equal(await panel.locator('.auto-repair-dot.is-running').count(), 1)
  assert.equal(await panel.locator('.auto-repair-row').count(), 1)
}
