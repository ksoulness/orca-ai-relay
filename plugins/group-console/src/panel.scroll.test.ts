// A structural guard on the panel's history list.
//
// The measured failure this protects against: the list used to be rebuilt wholesale
// on every state change, so an operator reading history lost their place (measured
// in a real page: the card at the reading position changed identity while the scroll
// container stayed put). The scroll behaviour itself is measured against this very
// file in a real browser page; these assertions only keep the shape that makes that
// measurement hold, so the wholesale rebuild cannot come back. The file is read by
// name, the same way core/process.ts reaches a node builtin without node typings.
import { assert, test } from 'orca/testing'

async function panelHtml(): Promise<string> {
  const specifier = 'node:fs'
  const fs = (await import(/* @vite-ignore */ specifier)) as { readFileSync: (path: URL) => string }
  return fs.readFileSync(new URL('./panel.html', import.meta.url))
}

test('the history list is never rebuilt wholesale', async () => {
  const html = await panelHtml()
  assert.equal(/\.turns\.innerHTML\s*=/.test(html), false)
  assert.equal(/el\.turns\.innerHTML/.test(html), false)
})

test('cards and member rows keep their own keyed nodes', async () => {
  const html = await panelHtml()
  assert.equal(html.includes('function patchCard('), true)
  assert.equal(html.includes('function patchRow('), true)
  assert.equal(html.includes("node.setAttribute('data-turn', turn.id)"), true)
  assert.equal(html.includes("fresh.setAttribute('data-row', row.member)"), true)
})

test('the reading position is measured before the list is touched and restored after', async () => {
  const html = await panelHtml()
  const body = html.slice(html.indexOf('function renderTurns()'))
  const measured = body.indexOf('firstVisibleCard(box)')
  const restored = body.indexOf('restoreScroll(box, anchor)')
  assert.equal(measured > 0, true)
  assert.equal(restored > measured, true)
  // At the very top it stays at the top.
  assert.equal(body.includes('box.scrollTop !== 0) box.scrollTop = 0'), true)
})
