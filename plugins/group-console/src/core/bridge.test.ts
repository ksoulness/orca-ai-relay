// The bridge transport on its own: one fixed child process, a ready handshake,
// one JSON line per request and one JSON answer per request id.
import { assert, test } from 'orca/testing'
import { ProcessBridge, type BridgeSettings, type MemberTarget } from './bridge'
import type { ProcessPort, ProcessSpec } from './process'

const hark: MemberTarget = {
  member: 'hark',
  label: 'Hark',
  urlPrefix: 'https://hark.com/chat',
  hosts: ['hark.com']
}

const settings: BridgeSettings = {
  enabled: true,
  scriptPath: 'C:/plugins/group-console/bridge/GroupBridge.ps1',
  pwsh: 'pwsh',
  orcaCli: '',
  liveWrites: true,
  workspaceId: 'folder:ws-1',
  members: [hark],
  replyTimeoutMs: 60,
  readyTimeoutMs: 60
}

type Harness = { bridge: ProcessBridge; writes: string[]; specs: ProcessSpec[] }

function harness(answer: (request: Record<string, unknown>) => Record<string, unknown> | null): Harness {
  const writes: string[] = []
  const specs: ProcessSpec[] = []
  let line: ((text: string) => void) | null = null
  let exited = false
  const port: ProcessPort = {
    async start(spec) {
      specs.push(spec)
      setTimeout(() => line?.('@@GCS ready {"ok":true,"op":"ready","pid":4242}'), 0)
    },
    async write(text) {
      writes.push(text)
      const request = JSON.parse(text) as Record<string, unknown>
      const reply = answer(request)
      if (reply) setTimeout(() => line?.(`@@GCS ${String(request.id)} ${JSON.stringify(reply)}`), 0)
    },
    onLine(handler) {
      line = handler
    },
    onExit() {
      exited = true
    },
    async stop() {
      line = null
    },
    running() {
      return !exited && specs.length > 0
    },
    stderrTail() {
      return ''
    }
  }
  const yieldOnce = () => new Promise<void>((resolve) => setTimeout(resolve, 1))
  return { bridge: new ProcessBridge(port, settings, yieldOnce), writes, specs }
}

test('one fixed child process with a native argument array and no shell', async () => {
  const { bridge, specs } = harness(() => ({ ok: true, op: 'probe', members: [] }))
  const result = await bridge.probe()
  assert.equal(result.ok, true)
  assert.equal(specs.length, 1)
  assert.equal(specs[0].command, 'pwsh')
  assert.deepEqual(specs[0].args, [
    '-NoProfile',
    '-NonInteractive',
    '-File',
    'C:/plugins/group-console/bridge/GroupBridge.ps1',
    'serve'
  ])
  // No shell switch, no execution-policy bypass, and no operator text in argv.
  assert.equal(specs[0].args.includes('-ExecutionPolicy'), false)
  assert.equal(specs[0].args.includes('Bypass'), false)
  assert.equal(specs[0].args.some((arg) => arg.includes('"op"')), false)
})

test('one request is one JSON line, answered by its own id', async () => {
  const { bridge, writes } = harness(() => ({
    ok: true,
    op: 'read',
    bound: true,
    pageId: 'page-1',
    url: 'https://hark.com/chat',
    conversationKey: 'conv',
    draft: false,
    detail: '读取完成',
    model: { answers: [{ index: 0, turn: 1, text: '答案' }], composerText: '' }
  }))
  const result = await bridge.read(hark, 'page-1')
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(writes.length, 1)
  assert.equal(writes[0].includes('\n'), false)
  assert.equal(result.value.model?.answers[0].text, '答案')
  assert.equal(result.value.bound, true)
})

test('an operator message stays data inside the JSON line, never an argument', async () => {
  const { bridge, writes } = harness(() => ({
    ok: true,
    op: 'submit',
    pageId: 'page-1',
    anchor: { turnIndex: 3, answerCount: 1, conversationKey: 'conv' }
  }))
  const text = '第一行\n第二行 "带引号" ; rm -rf /'
  const result = await bridge.submit(hark, 'page-1', text)
  assert.equal(result.ok, true)
  assert.equal(writes.length, 1)
  const parsed = JSON.parse(writes[0]) as Record<string, unknown>
  assert.equal(parsed.text, text)
  assert.equal(parsed.member, 'hark')
  assert.equal(writes[0].includes('\n'), false)
})

test('the live-write gate refuses to submit before anything is written', async () => {
  const { bridge, writes } = harness(() => ({ ok: true, op: 'submit' }))
  bridge.retarget({ ...settings, liveWrites: false })
  const result = await bridge.submit(hark, 'page-1', '不该发出去')
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'live_writes_disabled')
  assert.equal(writes.length, 0)
})

test('a child that never answers is reported as no reply, not as success', async () => {
  const { bridge } = harness(() => null)
  const result = await bridge.read(hark, null)
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'bridge_no_reply')
})

test('a child that never says it is ready refuses to send anything', async () => {
  const writes: string[] = []
  const port: ProcessPort = {
    async start() {
      /* never becomes ready */
    },
    async write(text) {
      writes.push(text)
    },
    onLine() {},
    onExit() {},
    async stop() {},
    running() {
      return false
    },
    stderrTail() {
      return 'boom'
    }
  }
  const bridge = new ProcessBridge(port, settings, () => new Promise<void>((resolve) => setTimeout(resolve, 1)))
  const result = await bridge.probe()
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'bridge_not_ready')
  assert.equal(writes.length, 0)
})

test('a disabled bridge never starts a process', async () => {
  const { bridge, specs } = harness(() => ({ ok: true, op: 'probe', members: [] }))
  bridge.retarget({ ...settings, enabled: false })
  const result = await bridge.probe()
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'bridge_disabled')
  assert.equal(specs.length, 0)
})

test('every request names the exact workspace, never all of them', async () => {
  // The binding is workspace + page + conversation. A request that named "all" would
  // let the child pick a look-alike tab from another workspace, which is the exact
  // failure the exact binding exists to prevent.
  const { bridge, writes } = harness((request) => {
    if (request.op === 'submit') {
      return { ok: true, op: 'submit', pageId: 'page-1', anchor: { turnIndex: 1 } }
    }
    return {
      ok: true,
      op: 'read',
      bound: true,
      pageId: 'page-1',
      url: 'https://hark.com/chat',
      draft: false,
      detail: '读取完成',
      model: { turns: [], answers: [] }
    }
  })
  assert.equal((await bridge.probe()).ok, true)
  assert.equal((await bridge.read(hark, null)).ok, true)
  assert.equal((await bridge.submit(hark, 'page-1', '正文')).ok, true)
  assert.equal(writes.length, 3)
  for (const line of writes) {
    const parsed = JSON.parse(line) as Record<string, unknown>
    assert.equal(parsed.worktree, 'folder:ws-1')
    assert.equal(String(parsed.worktree) === 'all', false)
  }
})

test('a bridge with no workspace refuses before starting a process', async () => {
  const { bridge, specs, writes } = harness(() => ({ ok: true, op: 'probe', members: [] }))
  bridge.retarget({ ...settings, workspaceId: '   ' })
  const result = await bridge.probe()
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'workspace_not_configured')
  assert.equal(specs.length, 0)
  assert.equal(writes.length, 0)
})
