# Validation record

What was actually run, on which versions, and what it proves. No live send was
performed at any point: no message was typed into a page, no Mail was sent, and
no bot, profile or upstream file was modified.

## Environment

| item | value |
| --- | --- |
| Orca CLI | `1.4.304` (`orca --version`, and the binary's product version agree) |
| PowerShell | `7.7.1` |
| git | `2.54.0.windows.1` |
| platform | Windows, PowerShell 7 |

## CLI help checks

Read-only `--help` runs against the installed CLI confirmed every subcommand the
relay calls, including the options it depends on:

- `orca tab list` with `--worktree` and `--json`
- `orca tab show` with `--page` and `--json`
- `orca snapshot` with `--page`, `--interactive`, `--compact`, `--json`
- `orca fill` with `--element`, `--value-stdin`, `--expect-url`, `--page`
- `orca keypress` with `--key`, `--expect-url`, `--page`
- `orca click` with `--element`, `--expect-url`, `--page`
- `orca get` with `--what`, `--element`, `--page`
- `orca eval` with `--expression`, `--expect-url`, `--page`
- `orca orchestration reply` with `--id`, `--body-file`, `--from`
- `orca bot reply` with `--text-file`

Read-only calls (`tab list`, `tab show`, `snapshot`, `get`, `eval`,
`worktree current`) were also run once each to confirm the JSON envelope shape
documented in [CLI-CONTRACT.md](CLI-CONTRACT.md). Those runs produced no side
effects: they only read.

## Test suite

```powershell
pwsh -NoProfile -File .\tests\Run-Tests.ps1 -IncludeAudit
```

Result: **31 passed, 0 failed.**

Coverage by area:

| area | cases | proves |
| --- | --- | --- |
| config | 3 | defaults applied; a missing `urlPrefix` or `reply.expression` stops the run |
| tab selection | 6 | one match wins; zero, several, and stale-pin cases all refuse; pin and worktree filters narrow deliberately |
| composer selection | 5 | the named box wins over a search box; ambiguity, bad index and no match all refuse |
| answer settling | 3 | a settled new answer is returned; unchanged baseline and still-changing text both refuse |
| reply target | 4 | orchestration answers the original message id; a missing id refuses; thread and stdout routes are correct |
| plan mode | 2 | the resolve step writes nothing, and the body never appears in any command line |
| one-shot send | 3 | body delivered verbatim on stdin, submit once, confirm, one reply carrying the exact multi-line answer; unconfirmed send neither resends nor replies; empty body refuses before any runtime call |
| static guards | 2 | the scripts contain no dynamic evaluation and never build `--value` / `--body` from a variable |
| CLI wiring | 2 | a missing config or body file exits 2 cleanly |
| data audit | 1 | the staged tree passes `scripts/Audit-Staged.ps1` |

All runtime interaction in these tests goes through an injected fake invoker
that replays synthetic envelopes from `tests/fixtures/`, so the Orca runtime is
never touched.

## Data audit

`scripts/Audit-Staged.ps1` scanned every staged and tracked file for:

- credentials (GitHub, OpenAI-style, Slack, AWS, bearer headers, private keys)
- email addresses, absolute Windows home paths, loopback or LAN URLs
- Orca runtime metadata, session handles and dispatch ids
- any GUID outside the documented synthetic set
- binary content and oversized files

Result: clean.

## Provenance

The behaviour rules in this repository were written for this project. A local
bot's own `SOUL.md` was read once as a behaviour reference for what a relay
must refuse, and no text from it, no identifier from it, and no other local
configuration is reproduced here. Nothing in this repository is Orca source
code, a desktop adapter, or a copy of an installed profile.

## Known limits

- `reply.expression` is site-specific by design; the shipped example is a
  pattern to adapt, not a guaranteed selector.
- `fill --value-stdin` drops one trailing newline.
- Page changes between the snapshot and the fill are caught only by the
  post-submit value check, so a rewritten page still needs a human look.
- The relay reuses an existing signed-in tab. If that tab is signed out, the
  correct behaviour is to stop, not to log in.
