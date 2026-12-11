# Validation record

What was actually run, on which versions, and what it proves. No live send was
performed at any point: no message was typed into a page, no mail was sent, and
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

The multi-destination work added no Orca CLI call at all: a destination is a
config entry, and every runtime call the relay makes is one of the commands
above.

## Test suite

```powershell
pwsh -NoProfile -File .\tests\Run-Tests.ps1 -IncludeAudit
```

Result: **59 passed, 0 failed.**

Coverage by area:

| area | cases | proves |
| --- | --- | --- |
| config | 3 | defaults applied; a missing `urlPrefix` or `reply.expression` stops the run |
| destination set | 12 | several destinations load with their own settings; the shipped multi-destination example lists the documented public names; the shipped single-`dot` example still loads as one destination; `targets` + `dot` together, an empty map, an unknown or removed key, a shared block beside `targets`, an unknown key in a nested block, a destination missing its own prefix or expression, a name with surrounding whitespace, and names differing only by letter case are all refused |
| destination resolution | 7 | the exact name resolves; letter case alone does not matter; an unlisted name, a prefix, a longer guess and a trailing space are refused and the configured names are listed; several destinations with no name is refused; a single destination may be unnamed; two names differing only by case are ambiguous and never picked |
| tab selection | 6 | one match wins; zero, several, and stale-pin cases all refuse; pin and worktree filters narrow deliberately |
| composer selection | 5 | the named box wins over a search box; ambiguity, bad index and no match all refuse |
| answer settling | 3 | a settled new answer is returned; unchanged baseline and still-changing text both refuse |
| reply target | 4 | orchestration answers the original message id; a missing id refuses; thread and stdout routes are correct |
| plan mode | 5 | the resolve step writes nothing; the body never appears in any command line; the named destination decides the tab, composer and answer; a non-ASCII destination name resolves to its own page; a destination whose tab is closed refuses rather than using another |
| destination list changes | 2 | a destination added by editing the file becomes usable with no code change; a destination removed from the file fails closed with no fallback and no runtime call |
| one-shot send | 4 | body delivered verbatim on stdin, submit once, confirm, one reply carrying the exact multi-line answer; unconfirmed send neither resends nor replies; empty body refuses before any runtime call; the body reaches only the named destination and the other pages are never touched |
| static guards | 2 | the scripts contain no dynamic evaluation and never build `--value` / `--body` from a variable |
| CLI wiring | 5 | a missing config or body file exits 2 cleanly; `-ListDestinations` lists the configured names and exits 0; an unlisted destination exits 2; several destinations with no `-Destination` exits 2 |
| data audit | 1 | the staged tree passes `scripts/Audit-Staged.ps1` |

The same command runs on every push to `main` and on every pull request through
`.github/workflows/tests.yml` (Windows runner, `pwsh` 7), so the published tree
is checked by the same suite that is described here.

All runtime interaction in these tests goes through an injected fake invoker
that replays synthetic envelopes from `tests/fixtures/`, so the Orca runtime is
never touched. The add and remove cases edit a temporary config file the way an
operator would, and assert that the next run follows the file.

## Data audit

`scripts/Audit-Staged.ps1` scanned every staged and tracked file for:

- credentials (GitHub, OpenAI-style, Slack, AWS, bearer headers, private keys)
- email addresses, absolute Windows home paths, loopback or LAN URLs
- Orca runtime metadata, session handles and dispatch ids
- any GUID outside the documented synthetic set
- binary content and oversized files

Result: clean.

## Public examples

Every destination in the shipped examples is a placeholder: `.example` hosts,
generic composer names, no page ids, no conversation URLs, no credentials, no
worktree ids. The destination *names* are product keywords (`Dot`, `gpt`,
`Muse网页`, `Hark`, `AGY`, `Claude`, `豆包`, `DeepSeek`) because that is what a
config key looks like, and the docs state plainly that `gpt` is a separate
destination from `Dot`, and that `Muse网页` is the Muse web chat page rather than
the Muse handoff route.

## Provenance

The behaviour rules in this repository were written for this project. A local
bot's own `SOUL.md` was read once as a behaviour reference for what a relay
must refuse, and no text from it, no identifier from it, and no other local
configuration is reproduced here. Nothing in this repository is Orca source
code, a desktop adapter, or a copy of an installed profile.

## Known limits

- `reply.expression` is site-specific by design; the shipped example is a
  pattern to adapt, not a guaranteed selector. Each destination needs its own,
  and the tests cannot prove a real page still matches it.
- `fill --value-stdin` drops one trailing newline.
- Page changes between the snapshot and the fill are caught only by the
  post-submit value check, so a rewritten page still needs a human look.
- The relay reuses an existing signed-in tab. If that tab is signed out, the
  correct behaviour is to stop, not to log in.
- Destination names are compared by whole name, ignoring letter case. Nearby
  names (`Muse网页` and `Muse webpage`) are not treated as the same destination,
  and nothing warns that they look alike: choose names that cannot be confused.
