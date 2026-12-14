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
  const limit = "document.getElementById('自动修复并发')"
  const enterLimit = value => evaluate(`(() => {
    const control = ${limit}
    control.focus()
    control.value = ${JSON.stringify(value)}
    control.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)

  await wait(`${field}?.options.length === 3 && !${field}.disabled`)
  assert.equal(await evaluate(`${limit}.value`), '3')
  for (const invalid of ['', '0', '1.5', '-1', '1e1', '101']) {
    await enterLimit(invalid)
    assert.equal(await evaluate(`${limit}.getAttribute('aria-invalid')`), 'true')
    for (const label of ['应用设置', '启用预览', '启用自动修复'])
      assert.equal(await evaluate(`!!(${button(label)})`), false)
  }
  assert.equal((await status()).config.concurrency, 3)
  await enterLimit('12')
  assert.equal(await evaluate(`document.activeElement === ${limit}`), true)
  assert.equal(await evaluate(`${field}.value`), '')
  assert.match(await evaluate(`${field}.selectedOptions[0].textContent`), /跟随 Orca 默认.*Codex/)
  await choose('claude')
  await press('启用预览')
  await wait(`${badge} === '预览运行中' && !${field}.disabled`)
  assert.equal((await status()).config.agentId, 'claude')
  assert.equal((await status()).config.concurrency, 12)
  assert.equal(await evaluate(`${field}.value`), 'claude')
  await screenshot('auto-repair-agent-light-360', 'light', 360)

  await call('fixture.auto-agents-remove')
  await evaluate('void (Date.now = ((now) => () => now() + 31_000)(Date.now))')
  await wait("document.querySelector('.auto-repair')?.innerText.includes('不可用，请重新选择')")
  assert.equal(await evaluate(`${limit}.value`), '12')
  assert.equal(await evaluate(`${field}.value`), 'claude')
  assert.equal((await status()).config.agentId, 'claude')
  await press('立即检查')
  await wait(`${badge} === '预览运行中' && !!document.querySelector('.auto-repair-row') && !${field}.disabled`)
  await screenshot('auto-repair-agent-unavailable-dark-460', 'dark', 460)

  await press('暂停自动修复')
  await wait(`${badge} === '已暂停' && !${field}.disabled`)
  assert.equal(await evaluate(`${field}.value`), 'claude')
  await choose('')
  await enterLimit('5')
  await press('应用设置')
  await wait(`![...document.querySelectorAll('.auto-repair button')].some(b => b.textContent === '应用设置')`)
  const saved = await status()
  assert.equal(saved.config.agentId, null)
  assert.equal(saved.config.concurrency, 5)
  assert.equal(saved.config.enabled, false)
  assert.equal(await evaluate(`${field}.value`), '')
  await press('启用自动修复')
  await wait(`${badge} === '自动修复运行中' && !${field}.disabled`)
  assert.equal((await status()).config.mode, 'execute')
  assert.equal((await status()).config.concurrency, 5)
  await screenshot('auto-repair-execute-light-360', 'light', 360)
  return { explicitExecution: true, followsByDefault: true, explicitSaved: true, unavailablePreserved: true, previewContinues: true, pausedSave: true }
}
