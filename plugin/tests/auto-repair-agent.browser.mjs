import assert from 'node:assert/strict'

// Only against the isolated html-worker fixture, never a live ONES account.
export async function exerciseAutoRepairAgent({ evaluate, wait, screenshot }) {
  const field = "document.getElementById('默认 Agent')"
  const badge = "document.querySelector('.auto-repair-badge')?.innerText"
  const call = (name, input = {}) =>
    evaluate(`orca.host.call('plugin.request', ${JSON.stringify({ name, input })}).then(r => r.output.value)`)
  const button = label =>
    `[...document.querySelectorAll('.auto-repair button')].find(b => b.textContent === ${JSON.stringify(label)} && !b.disabled)`
  const press = async label => {
    await wait(`!!(${button(label)})`)
    await evaluate(`(${button(label)}).click()`)
  }
  const choose = async value => {
    await wait(`${field} && !${field}.disabled`)
    await evaluate(`(() => {
      const control = ${field}
      control.value = ${JSON.stringify(value)}
      control.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
  }
  const status = () => call('auto.status', { team: 'team' })

  await wait(`${field}?.options.length === 3 && !${field}.disabled`)
  assert.equal(await evaluate(`${field}.value`), '')
  assert.match(await evaluate(`${field}.selectedOptions[0].textContent`), /跟随 Orca 默认.*Codex/)
  await choose('claude')
  await press('启用预览')
  await wait(`${badge} === '预览运行中' && !${field}.disabled`)
  assert.equal((await status()).config.agentId, 'claude')
  assert.equal(await evaluate(`${field}.value`), 'claude')
  await screenshot('auto-repair-agent-light-360', 'light', 360)

  await call('fixture.auto-agents-remove')
  await evaluate('void (Date.now = ((now) => () => now() + 31_000)(Date.now))')
  await wait("document.querySelector('.auto-repair')?.innerText.includes('不可用，请重新选择')")
  assert.equal(await evaluate(`${field}.value`), 'claude')
  assert.equal((await status()).config.agentId, 'claude')
  await press('立即检查')
  await wait(`${badge} === '预览运行中' && !!document.querySelector('.auto-repair-row') && !${field}.disabled`)
  await screenshot('auto-repair-agent-unavailable-dark-460', 'dark', 460)

  await press('暂停自动修复')
  await wait(`${badge} === '已暂停' && !${field}.disabled`)
  assert.equal(await evaluate(`${field}.value`), 'claude')
  await choose('')
  await press('应用设置')
  await wait(`![...document.querySelectorAll('.auto-repair button')].some(b => b.textContent === '应用设置')`)
  const saved = await status()
  assert.equal(saved.config.agentId, null)
  assert.equal(saved.config.enabled, false)
  assert.equal(await evaluate(`${field}.value`), '')
  await press('启用自动修复')
  await wait(`${badge} === '自动修复运行中' && !${field}.disabled`)
  assert.equal((await status()).config.mode, 'execute')
  await screenshot('auto-repair-execute-light-360', 'light', 360)
  return { explicitExecution: true, followsByDefault: true, explicitSaved: true, unavailablePreserved: true, previewContinues: true, pausedSave: true }
}
