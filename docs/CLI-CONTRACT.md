# Orca CLI surface this was validated against

Validated read-only against the installed CLI: Orca `1.4.304`, PowerShell
`7.7.1`. Every command below was confirmed with `orca <command> --help`, and the
read-only ones (`tab list`, `tab show`, `snapshot`, `get`, `eval`,
`worktree current`) were confirmed to return the JSON envelope this relay
parses.

## Envelope shape

Orca agent-facing commands return:

```json
{ "ok": true, "result": { }, "_meta": { } }
```

`ConvertFrom-RelayEnvelope` refuses anything whose `ok` is not `true`, so a
failed call can never be read as success.

## Commands used

| purpose | command | options relied on |
| --- | --- | --- |
| find the tab | `orca tab list` | `--worktree <selector or all>`, `--show-profile`, `--json` |
| confirm the tab | `orca tab show` | `--page <id>`, `--worktree`, `--json` |
| read the page structure | `orca snapshot` | `--page <id>`, `--interactive`, `--compact`, `--depth`, `--selector`, `--json` |
| type the body | `orca fill` | `--element <ref>` or `--selector`, `--value-stdin`, `--expect-url`, `--page <id>` |
| submit | `orca keypress` | `--key <name>`, `--page <id>`, `--expect-url` |
| submit, button variant | `orca click` | `--element <ref>`, `--page <id>`, `--expect-url` |
| confirm the box is empty | `orca get` | `--what value`, `--element <ref>`, `--page <id>`, `--json` |
| read the answer | `orca eval` | `--expression <js>`, `--page <id>`, `--expect-url`, `--json` |
| answer the original requester | `orca orchestration reply` | `--id <message_id>`, `--body-file <path>`, `--from <handle>`, `--run`, `--json` |
| answer the waking thread | `orca bot reply` | `--text-file <path>`, `--text`, `--json` |
| scope discovery | `orca worktree current`, `orca bot list`, `orca bot chats` | `--json` |

## Result fields the relay reads

| call | field path | used as |
| --- | --- | --- |
| `tab list` | `result.tabs[]`: `browserPageId`, `url`, `title`, `worktreeId`, `index`, `active`, `profileId` | selection input |
| `tab show` | `result.tab`: the same fields | URL re-assertion |
| `snapshot` | `result.refs.<ref>.role`, `result.refs.<ref>.name`, `result.snapshot`, `result.url` | composer resolution |
| `get` | `result.value` (also `text`, `count`, `box`) | send confirmation |
| `eval` | `result.result` as a string, plus `result.origin` | answer text |

## Behavioural notes that shaped the design

- `fill --value-stdin` reads the payload from stdin and drops one trailing
  newline; it rejects empty input. That is why the body is always sent from a
  file or a variable and never assembled into an argument string.
- `--page <id>` is the stable handle; `--index` is positional and drifts. The
  relay always uses `--page`.
- Most browser verbs accept `--expect-url`, which fails before acting when the
  page is elsewhere. It needs an exact absolute URL, so it suits a pinned tab
  and not a prefix; prefix checks are done with `tab show` instead.
- `orca orchestration reply` accepts `--body-file -` and `--from <handle>`. The
  relay passes a real file so multi-line answers survive byte-exactly.
- `orca bot reply` answers wherever the run was woken (issue, pull request or
  thread) and accepts `--text-file`, which is the right shape for a verbatim
  relay.
- Reply tooling needs no URL, token or account of its own: it uses the caller
  identity Orca already has.

## Not used, on purpose

- `orca tab create`: the relay reuses one existing signed-in tab and never opens
  new ones.
- `orca terminal send`, `orca computer *`, `orca automations *`: out of scope
  for a courier and unnecessary authority.
- Any executor of the forwarded text: there is none anywhere in this repo.
