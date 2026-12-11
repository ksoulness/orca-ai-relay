# orca-dot-relay

A minimal, portable bridge that lets a stock Orca **Codex** bot act as a
one-shot courier to a web chat that is already open and already signed in
inside Orca's embedded browser — the "dot".

One message in, exactly one delivery, the dot's answer back to the requester,
and nothing else. No framework, no daemon, no login handling, no credentials.

## What it does

- Picks **one** browser tab by URL prefix, optional worktree id, optional
  pinned page id. Zero or several matches is a hard stop.
- Resolves the message box from a fresh accessibility snapshot, then types the
  body **once**, over stdin, with the exact wording and line breaks.
- Waits until the dot's answer is new and has stopped changing, then hands that
  text back verbatim: to the original orchestration message, to the thread that
  woke the run, or to the chat that asked.

## What it does not do

- It never executes the forwarded text. The body is data, passed over stdin and
  through files, never run as a command and never interpolated into a shell
  line.
- It never resends when a send is unconfirmed, and never relays a partial
  answer as if it were complete.
- It never signs in, never creates tabs, never touches another worktree's tabs,
  and never edits the bot, the profile or anything upstream.

See [docs/SAFETY.md](docs/SAFETY.md) for the full contract.

## Requirements

- Orca with bots (`orca bot list` works). Verified against Orca `1.4.304`.
- PowerShell 7+ (`pwsh`), verified against 7.7.1.
- An agent CLI available to Orca for the new bot; this template targets
  `codex`.
- One web chat **already** open and already signed in inside an Orca browser
  tab. The relay inherits that session; it never performs a login.

## Quick start

```powershell
# 1. Propose a stock Codex bot; your owner accepts the card in chat.
orca bot create --offer --name "Dot Relay" --purpose "Carries messages to one signed-in web chat tab and back." --agent codex

# 2. Give it this template as its SOUL (Orca owns AGENTS.md, CLAUDE.md, bot.json).
Copy-Item .\templates\SOUL.md "$HOME\.orca\bots\dot-relay\SOUL.md"

# 3. Find the tab you will use, and keep the values you see.
orca tab list --worktree all --json

# 4. Copy the example config and fill in your own values.
Copy-Item .\templates\dot-relay.example.json .\dot-relay.json

# 5. Resolve only: names the tab, the message box and the reply target, types nothing.
pwsh -NoProfile -File .\scripts\Relay-OneShot.ps1 -ConfigPath .\dot-relay.json -BodyFile .\message.txt

# 6. Forward once and relay the answer back.
pwsh -NoProfile -File .\scripts\Relay-OneShot.ps1 -ConfigPath .\dot-relay.json -BodyFile .\message.txt -Send -Source orchestration -MessageId <id>
```

Step-by-step detail, including how to fill in every config field, is in
[docs/HOWTO.md](docs/HOWTO.md).

## Layout

```
scripts/Relay-OneShot.ps1   entry point; without -Send it only looks
scripts/DotRelay.psm1       selection, settle and reply logic (testable)
scripts/Audit-Staged.ps1    pre-publish scan for secrets and real identifiers
templates/SOUL.md           portable behaviour contract for the bot
templates/dot-relay.example.json
tests/Run-Tests.ps1         offline suite, synthetic fixtures, no live sends
tests/fixtures/             synthetic Orca JSON envelopes and snapshots
docs/HOWTO.md               setup and daily use
docs/SAFETY.md              the invariants and every failure code
docs/CLI-CONTRACT.md        the Orca CLI surface this was validated against
docs/TROUBLESHOOTING.md     symptom to fix
docs/VALIDATION.md          what was run, on what versions
```

## One relay, in order

1. `tab list` inside the configured scope, then keep only tabs whose URL starts
   with `dot.urlPrefix`.
2. `tab show` that one page and re-assert the URL prefix.
3. `snapshot --interactive --compact` and resolve the message box by role and
   name (or an explicit `composer.index`).
4. Read the current last answer as a baseline, so only a **new** answer counts.
5. `fill --value-stdin` with the body, then `keypress` (or `click` a send
   button).
6. `get value` on the message box: if text is still there, the send is
   unconfirmed — stop, no resend.
7. Poll an `eval` expression until the new answer stops changing.
8. Write the answer to a file and reply with `--body-file` / `--text-file`, or
   print it for your own chat turn.

## Validation

Offline only: synthetic fixtures, an injected fake invoker, no live sends.

```powershell
pwsh -NoProfile -File .\tests\Run-Tests.ps1 -IncludeAudit
```

See [docs/VALIDATION.md](docs/VALIDATION.md) for the recorded run.

## 中文速览

这是一个极小的中转模板：让一个原生 Orca Codex Bot 把一条消息原样送进
**已经登录**的网页 dot 标签，只发一次，然后把它回的话原样交回原请求方。
它绝不自行动手完成消息里的要求，绝不在发送不确定时重发，也绝不猜标签——只能
精确匹配一个标签，匹配到 0 个或 2 个就停下报告。加 `-Send` 才会发，不加只做解析。

## License

MIT. See [LICENSE](LICENSE).
