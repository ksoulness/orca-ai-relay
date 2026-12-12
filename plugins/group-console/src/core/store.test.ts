// The two repair tools: a read-only replay of one question, and a scoped drop of
// named turns. Both exist because a result can be proven invalid after the fact,
// and the fix must be provable and narrow.
import { assert, test } from 'orca/testing'
import { DEDUPE_WINDOW_MS, TURN_LIMIT, createTurn, dropTurns, findDuplicate, patchMember, pruneTurns, toTurnViews } from './store'
import type { GroupTurn } from './model'
import { messageKey } from './targets'

const targets = ['hark'] as const

test('a scoped drop removes exactly the named turns and keeps everything else', () => {
  const a = createTurn({ seq: 1, now: 1000, raw: '@Hark 一', body: '一', targets })
  const b = createTurn({ seq: 2, now: 2000, raw: '@Hark 二', body: '二', targets })
  const c = createTurn({ seq: 3, now: 3000, raw: '@Hark 三', body: '三', targets })
  const kept = dropTurns([a, b, c], [b.id])
  assert.deepEqual(
    kept.map((turn) => turn.body),
    ['一', '三']
  )
})

test('a scoped drop with unknown ids changes nothing', () => {
  const a = createTurn({ seq: 1, now: 1000, raw: '@Hark 一', body: '一', targets })
  const kept = dropTurns([a], ['gt-does-not-exist'])
  assert.equal(kept.length, 1)
  assert.equal(kept[0].id, a.id)
})

test('a scoped drop of every id empties the store without touching pages', () => {
  const a = createTurn({ seq: 1, now: 1000, raw: '@Hark 一', body: '一', targets })
  assert.deepEqual(dropTurns([a], [a.id]), [])
})

test('the store keeps the newest turns and the panel reads newest first', () => {
  let turns: GroupTurn[] = []
  for (let i = 1; i <= TURN_LIMIT + 3; i += 1) {
    turns = pruneTurns([...turns, createTurn({ seq: i, now: 1000 + i, raw: `@Hark ${i}`, body: String(i), targets: ['hark'] })])
  }
  assert.equal(turns.length, TURN_LIMIT)
  assert.equal(turns[turns.length - 1].body, String(TURN_LIMIT + 3))
  const views = toTurnViews(turns)
  assert.equal(views[0].body, String(TURN_LIMIT + 3))
})

test('a turn starts with one queued row per target and no fake result', () => {
  const turn = createTurn({ seq: 1, now: 1000, raw: '@全体 你好', body: '你好', targets: ['hark', 'muse'] })
  assert.equal(turn.members.length, 2)
  for (const row of turn.members) {
    assert.equal(row.state, 'queued')
    assert.equal(row.replyText, null)
  }
})

test('the same message inside the window is found, outside it is not', () => {
  const turn = createTurn({ seq: 1, now: 1000, raw: '@Hark x', body: 'x', targets: ['hark'] })
  const key = messageKey(['hark'], 'x')
  assert.equal(findDuplicate([turn], key, 1500)?.id, turn.id)
  assert.equal(findDuplicate([turn], key, 1000 + DEDUPE_WINDOW_MS + 1), null)
})

test('a patch touches one member only', () => {
  const turn = createTurn({ seq: 1, now: 1000, raw: '@全体 x', body: 'x', targets: ['hark', 'muse'] })
  const patched = patchMember([turn], turn.id, 'muse', { state: 'complete', replyText: '答案' })
  assert.equal(patched[0].members[0].state, 'queued')
  assert.equal(patched[0].members[1].replyText, '答案')
})