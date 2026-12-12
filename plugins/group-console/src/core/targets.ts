// Who a message can be addressed to, and how a leading mention is read.
//
// The eight members are exactly the relay destinations this repository already
// validated in Orca's embedded browser; nothing else is a member, ever.
//
// Rules nothing else in the plugin may relax:
//   * a target is read only from the START of the operator's own input; a mention
//     inside the body stays literal text, and member output is never parsed for
//     mentions at all (there is no path from a reply to a route);
//   * only members the operator has selected in the roster can be mentioned;
//     `@全体` means the selected roster, never all eight, and never auto-enables;
//   * an unknown leading `@name` refuses the whole message instead of guessing.
import { fingerprint } from './hash'

export const MEMBERS = [
  'hark',
  'muse',
  'claude',
  'gpt',
  'dot',
  'doubao',
  'deepseek',
  'gemini'
] as const
export type MemberId = (typeof MEMBERS)[number]

export const MEMBER_LABELS: Record<MemberId, string> = {
  hark: 'Hark',
  muse: 'Muse网页',
  claude: 'Claude',
  gpt: 'gpt',
  dot: 'Dot',
  doubao: '豆包',
  deepseek: 'DeepSeek',
  gemini: 'Gemini'
}

/** The two the group starts with; the rest are opt-in per operator choice. */
export const DEFAULT_ROSTER: MemberId[] = ['hark', 'muse']

/**
 * The exact tab binding for each member, taken from the destinations this
 * repository already validated in Orca's embedded browser. `urlPrefix` decides
 * which tab is the member; `hosts` is a second, exact check on that tab's host.
 */
export const MEMBER_PREFIX: Record<MemberId, string> = {
  hark: 'https://hark.com/chat',
  muse: 'https://muse.ai/thread/',
  claude: 'https://claude.ai/chat/',
  gpt: 'https://chatgpt.com/c/',
  dot: 'https://chatgpt.com/dots/',
  doubao: 'https://www.doubao.com/chat/',
  deepseek: 'https://chat.deepseek.com/a/chat/s/',
  gemini: 'https://gemini.google.com/app/'
}

export const MEMBER_HOSTS: Record<MemberId, string[]> = {
  hark: ['hark.com'],
  muse: ['muse.ai'],
  claude: ['claude.ai'],
  gpt: ['chatgpt.com'],
  dot: ['chatgpt.com'],
  doubao: ['www.doubao.com', 'doubao.com'],
  deepseek: ['chat.deepseek.com'],
  gemini: ['gemini.google.com']
}

export type TargetToken = MemberId | 'all'

export function tokenOf(member: MemberId): string {
  return `@${MEMBER_LABELS[member]}`
}

export const ALL_TOKEN = '@全体'

const ALIASES: Record<string, TargetToken> = {
  hark: 'hark',
  'hark网页': 'hark',
  muse: 'muse',
  'muse网页': 'muse',
  museweb: 'muse',
  claude: 'claude',
  gpt: 'gpt',
  chatgpt: 'gpt',
  dot: 'dot',
  '豆包': 'doubao',
  doubao: 'doubao',
  deepseek: 'deepseek',
  gemini: 'gemini',
  '全体': 'all',
  all: 'all',
  everyone: 'all',
  '所有人': 'all'
}

export type RejectCode =
  | 'empty_message'
  | 'no_target'
  | 'unknown_target'
  | 'empty_body'
  | 'empty_roster'
  | 'member_not_selected'

export type ParsedInput =
  | {
      ok: true
      targets: MemberId[]
      mentions: string[]
      body: string
      raw: string
    }
  | { ok: false; code: RejectCode; message: string; raw: string }

function isNameChar(ch: string): boolean {
  return /[\p{L}\p{N}_-]/u.test(ch)
}

export function isMemberId(value: unknown): value is MemberId {
  return typeof value === 'string' && (MEMBERS as readonly string[]).includes(value)
}

/** Canonical order, deduped, `all` expanded to the selected roster only. */
export function normalizeTargets(tokens: readonly TargetToken[], roster: readonly MemberId[]): MemberId[] {
  const selected = MEMBERS.filter((member) => roster.includes(member))
  const wanted = new Set<MemberId>()
  for (const token of tokens) {
    if (token === 'all') {
      for (const member of selected) wanted.add(member)
      continue
    }
    wanted.add(token)
  }
  return MEMBERS.filter((member) => wanted.has(member))
}

/**
 * Reads one operator message. Leading `@name` runs are targets; everything after
 * them is the body, unchanged apart from outer whitespace.
 */
export function parseOperatorInput(raw: string, roster: readonly MemberId[]): ParsedInput {
  const selected = MEMBERS.filter((member) => roster.includes(member))
  const text = raw.trim()
  if (text === '') {
    return { ok: false, code: 'empty_message', message: '消息为空：先写内容，再用 @成员 指定目标。', raw }
  }
  if (selected.length === 0) {
    return {
      ok: false,
      code: 'empty_roster',
      message: '还没有选中任何成员：先在面板上挑一个或几个成员，再发送。',
      raw
    }
  }
  const tokens: TargetToken[] = []
  const mentions: string[] = []
  const notSelected: string[] = []
  let cursor = 0
  let sawMention = false
  while (cursor < text.length) {
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1
    if (text[cursor] !== '@') break
    const start = cursor
    cursor += 1
    let end = cursor
    while (end < text.length && isNameChar(text[end])) end += 1
    const name = text.slice(cursor, end)
    if (name === '') {
      cursor = start
      break
    }
    const token = ALIASES[name.toLowerCase()]
    if (!token) {
      return {
        ok: false,
        code: 'unknown_target',
        message: `未知目标 @${name}：可用 ${selected.map((member) => tokenOf(member)).join('、')}、${ALL_TOKEN}，未发送。`,
        raw
      }
    }
    sawMention = true
    cursor = end
    if (token !== 'all' && !selected.includes(token)) {
      notSelected.push(`@${name}`)
      continue
    }
    if (!tokens.includes(token)) tokens.push(token)
    const typed = `@${name}`
    if (!mentions.includes(typed)) mentions.push(typed)
  }
  if (!sawMention) {
    return {
      ok: false,
      code: 'no_target',
      message: `缺少目标：消息必须以 ${selected.map((member) => tokenOf(member)).join('、')} 或 ${ALL_TOKEN} 开头，未发送。`,
      raw
    }
  }
  if (notSelected.length > 0) {
    return {
      ok: false,
      code: 'member_not_selected',
      message: `${notSelected.join('、')} 不在已选成员里：先在面板上勾选该成员，未发送。`,
      raw
    }
  }
  const body = text.slice(cursor).trim()
  if (body === '') {
    return { ok: false, code: 'empty_body', message: '只有目标没有内容：补上要发的话再发送。', raw }
  }
  return { ok: true, targets: normalizeTargets(tokens, selected), mentions, body, raw: text }
}

/** One message's identity for dedupe: same targets and same body is one message. */
export function messageKey(targets: readonly MemberId[], body: string): string {
  return fingerprint(`${targets.join(',')}\u0000${body.trim()}`)
}
