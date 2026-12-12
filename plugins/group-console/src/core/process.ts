// The one process this plugin ever starts.
//
// A `trusted-worker` plugin runs as a Node process with the user's own account, so
// it can start a child process directly - exactly what the installed MIT Muse
// plugin does (`spawn(bin, args, { stdio: ['ignore','pipe','pipe'] })`). Doing that
// here means no terminal is created at all: no PTY wrapping, no typing into a
// shell, no terminal capabilities, and no bridge window in the user's IDE.
//
// What keeps it narrow:
//   * `shell: false` and a native argument array, so nothing is ever parsed by a
//     shell and no operator text can become an argument;
//   * the command and its arguments are built here from operator-set settings,
//     never from anything the panel sends;
//   * one long-lived child for the plugin's whole lifetime (no process per turn);
//   * stdin carries JSON objects of a closed verb set, stdout answers them.
export type ProcessSpec = { command: string; args: readonly string[] }

export type ProcessPort = {
  start(spec: ProcessSpec): Promise<void>
  /** Writes one line to the child's stdin. */
  write(line: string): Promise<void>
  onLine(handler: (line: string) => void): void
  onExit(handler: (reason: string) => void): void
  stop(): Promise<void>
  running(): boolean
  /** The tail of the child's stderr, for an honest error message. */
  stderrTail(): string
}

type ChildLike = {
  stdin: { write(chunk: string): boolean; end(): void } | null
  stdout: { on(event: 'data', handler: (chunk: { toString(): string }) => void): void } | null
  stderr: { on(event: 'data', handler: (chunk: { toString(): string }) => void): void } | null
  on(event: 'exit', handler: (code: number | null, signal: string | null) => void): void
  on(event: 'error', handler: (error: Error) => void): void
  kill(): boolean
  killed?: boolean
  exitCode?: number | null
}

type SpawnLike = (
  command: string,
  args: readonly string[],
  options: Record<string, unknown>
) => ChildLike

async function loadSpawn(): Promise<SpawnLike> {
  const specifier = 'node:child_process'
  const module = (await import(/* @vite-ignore */ specifier)) as { spawn: SpawnLike }
  return module.spawn
}

export function createProcessPort(): ProcessPort {
  let child: ChildLike | null = null
  let spawnFn: SpawnLike | null = null
  let lineHandler: ((line: string) => void) | null = null
  let exitHandler: ((reason: string) => void) | null = null
  let buffer = ''
  let stderr = ''

  return {
    async start(spec: ProcessSpec): Promise<void> {
      if (child && child.exitCode === null) return
      spawnFn ??= await loadSpawn()
      const started = spawnFn(spec.command, [...spec.args], {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })
      child = started
      buffer = ''
      stderr = ''
      started.stdout?.on('data', (chunk) => {
        buffer += chunk.toString()
        let index = buffer.indexOf('\n')
        while (index >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/, '')
          buffer = buffer.slice(index + 1)
          if (line !== '' && lineHandler) lineHandler(line)
          index = buffer.indexOf('\n')
        }
      })
      started.stderr?.on('data', (chunk) => {
        stderr = (stderr + chunk.toString()).slice(-4000)
      })
      started.on('exit', (code, signal) => {
        child = null
        if (exitHandler) exitHandler(`桥进程已退出（code=${String(code)} signal=${String(signal)}）`)
      })
      started.on('error', (error) => {
        child = null
        stderr = (stderr + `\nspawn error: ${error.message}`).slice(-4000)
        if (exitHandler) exitHandler(`桥进程无法启动：${error.message}`)
      })
    },
    async write(line: string): Promise<void> {
      if (!child || !child.stdin) throw new Error('桥进程没有在运行')
      child.stdin.write(`${line}\n`)
    },
    onLine(handler: (line: string) => void): void {
      lineHandler = handler
    },
    onExit(handler: (reason: string) => void): void {
      exitHandler = handler
    },
    async stop(): Promise<void> {
      const running = child
      child = null
      if (!running) return
      try {
        running.stdin?.end()
      } catch {
        /* already gone */
      }
      try {
        running.kill()
      } catch {
        /* already gone */
      }
    },
    running(): boolean {
      return child !== null && child.exitCode === null
    },
    stderrTail(): string {
      return stderr
    }
  }
}
