import { assert, test } from 'orca/testing'
import {
  DEFAULT_ROSTER,
  MEMBERS,
  MEMBER_HOSTS,
  MEMBER_LABELS,
  MEMBER_PREFIX,
  messageKey,
  normalizeTargets,
  parseOperatorInput,
  type MemberId,
  type ParsedInput
} from './targets'

const TWO: MemberId[] = ['hark', 'muse']

function parse(text: string, roster: MemberId[] = TWO): Extract<ParsedInput, { ok: true }> {
  const result = parseOperatorInput(text, roster)
  if (!result.ok) throw new Error(`expected a parsed message, got ${result.code}: ${result.message}`)
  return result
}

function reject(text: string, roster: MemberId[] = TWO): Extract<ParsedInput, { ok: false }> {
  const result = parseOperatorInput(text, roster)
  if (result.ok) throw new Error(`expected a rejection, got targets ${result.targets.join(',')}`)
  return result
}

test('八个成员就是全部，且默认只勾选 Hark 与 Muse网页', () => {
  assert.deepEqual([...MEMBERS], ['hark', 'muse', 'claude', 'gpt', 'dot', 'doubao', 'deepseek', 'gemini'])
  assert.deepEqual(DEFAULT_ROSTER, ['hark', 'muse'])
  assert.equal(MEMBERS.includes('agy' as MemberId), false)
})

test('每个成员都有独立的标签页前缀与主机白名单', () => {
  const prefixes = MEMBERS.map((member) => MEMBER_PREFIX[member])
  assert.equal(new Set(prefixes).size, MEMBERS.length)
  for (const member of MEMBERS) {
    assert.ok(MEMBER_PREFIX[member].startsWith('https://'), `${member} must be https`)
    assert.ok(MEMBER_HOSTS[member].length > 0, `${member} needs a host`)
  }
  // gpt 与 Dot 同主机但前缀不同；Muse 与 gpt 也是两个独立成员。
  assert.deepEqual(MEMBER_HOSTS.gpt, MEMBER_HOSTS.dot)
  assert.notEqual(MEMBER_PREFIX.gpt, MEMBER_PREFIX.dot)
})

test('leading mentions become targets and the body keeps its own words', () => {
  const parsed = parse('@Hark @Muse 你好，讲个笑话')
  assert.deepEqual(parsed.targets, ['hark', 'muse'])
  assert.equal(parsed.body, '你好，讲个笑话')
  assert.deepEqual(parsed.mentions, ['@Hark', '@Muse'])
})

test('@全体 只展开已勾选的成员', () => {
  assert.deepEqual(parse('@全体 一句话').targets, ['hark', 'muse'])
  assert.deepEqual(parse('@全体 一句话', ['claude', 'gemini']).targets, ['claude', 'gemini'])
  assert.deepEqual(parse('@全体 一句话', ['muse']).targets, ['muse'])
})

test('重复提到同一成员只算一次，@全体 与成员一起也只等于已选集合', () => {
  assert.deepEqual(parse('@Hark @Hark 再来').targets, ['hark'])
  assert.deepEqual(parse('@全体 @Hark @Muse 一起').targets, ['hark', 'muse'])
})

test('名字大小写不敏感，别名可用', () => {
  assert.deepEqual(parse('@hark x').targets, ['hark'])
  assert.deepEqual(parse('@Muse网页 x').targets, ['muse'])
  assert.deepEqual(parse('@MUSEWEB x').targets, ['muse'])
  assert.deepEqual(parse('@所有人 x').targets, ['hark', 'muse'])
})

test('没勾选的成员不能被点名，也不会被悄悄发出去', () => {
  const rejected = reject('@Claude 帮个忙')
  assert.equal(rejected.code, 'member_not_selected')
  assert.equal(rejected.message.includes('@Claude'), true)
  // 勾上以后就可以
  assert.deepEqual(parse('@Claude 帮个忙', ['claude']).targets, ['claude'])
})

test('未知目标整条拒绝，可选目标在提示里列出', () => {
  const rejected = reject('@Slack 在吗')
  assert.equal(rejected.code, 'unknown_target')
  assert.equal(rejected.message.includes('@Slack'), true)
})

test('没有开头目标就拒绝，正文里的 @ 不算目标', () => {
  assert.equal(reject('随便说点什么').code, 'no_target')
  assert.equal(reject('请 @Hark 回答').code, 'no_target')
  const parsed = parse('@Hark 请把结论转给 @Muse 看看')
  assert.deepEqual(parsed.targets, ['hark'])
  assert.equal(parsed.body, '请把结论转给 @Muse 看看')
})

test('空消息、只有目标没有正文、没有勾选成员，都拒绝', () => {
  assert.equal(reject('   ').code, 'empty_message')
  assert.equal(reject('@Hark  ').code, 'empty_body')
  assert.equal(reject('@全体 x', []).code, 'empty_roster')
})

test('normalizeTargets 保持固定顺序并按已选集合展开', () => {
  assert.deepEqual(normalizeTargets(['muse', 'hark'], TWO), ['hark', 'muse'])
  assert.deepEqual(normalizeTargets(['all', 'hark'], ['hark']), ['hark'])
  assert.deepEqual(normalizeTargets([], TWO), [])
})

test('同一句给同一批成员只有一种身份', () => {
  const a = messageKey(['hark', 'muse'], '同一句话')
  const b = messageKey(['hark', 'muse'], '  同一句话  ')
  const c = messageKey(['hark'], '同一句话')
  assert.equal(a, b)
  assert.equal(a === c, false)
})

test('标签与 token 一一对应，gpt 与 Dot 不会被混成同一个', () => {
  assert.equal(MEMBER_LABELS.gpt, 'gpt')
  assert.equal(MEMBER_LABELS.dot, 'Dot')
  assert.notEqual(MEMBER_LABELS.gpt, MEMBER_LABELS.dot)
})
