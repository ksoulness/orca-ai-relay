# The opt-in tracked trial

The raw one-shot (`Relay-OneShot.ps1`) types once and waits inside the same
process. That is enough when the answer comes in a couple of minutes, and it is
the only thing this repository did until now.

This trial is the other half: the same one destination and the same single send,
but with three additions that a longer wait needs — a completion marker that
proves which answer belongs to which question, a local store that survives a
restart, and exactly one temporary scheduled automation per request so the wait
outlives the process that sent it.

It is opt-in, it is separate from the raw path, and it is a **trial**: the parts
that could only be confirmed on a real machine are listed under
[What is verified, and what is not](#what-is-verified-and-what-is-not).

## Why a marker

A web chat has no request ids. If the relay sends "summarise this" twice, the
second answer cannot be told apart from the first by text alone, and an answer
that was already on the page before the send looks exactly like a new one.

So, in the tracked path only, one line is appended to the question:

```
When you have finished answering, end your reply with this exact line on its
own, unchanged, with nothing after it: [[RELAY-<32 random hex characters>]]
```

The marker is fresh for every question, drawn from a cryptographic random
source, and is never reused. An answer counts only when the marker is present
**exactly once, as the last non-empty line**, in the last assistant message that
carries it. That single rule settles reused wording, stale answers, and answers
still being streamed. The marker line is removed before the answer is handed
back, so the requester never sees it.

## The shape of one request

| state | meaning | what a tick does |
| --- | --- | --- |
| `planned` | resolved and stored, nothing typed (`-Mode start` without `-Execute`) | waits for a human |
| `sending` | typed and submitted, confirmation not yet written | recovers to `sent` if the marker turn is on the page, otherwise `uncertain_dispatch` |
| `sent` | marker turn confirmed on the page | collects until the answer is complete |
| `answered` | a complete answer is stored in the local answer file | hands it back once |
| `delivered` | handback confirmed (or recorded as unconfirmed) | removes the temporary automation |
| `timed_out` | deadline and late grace both passed | removes the temporary automation |
| `send_rejected` | the page reported quota, disabled or ambiguous send | removes the temporary automation, never resends |
| `uncertain_dispatch` | the send could not be proven | removes the temporary automation, never resends |
| `manual_intervention` | the marker turn was edited or deleted by hand | closes without delivering |
| `superseded` | a later user turn appeared after ours | closes without delivering |
| `abandoned` | closed by the operator | removes the temporary automation |
| `failed` | the marker appears in several turns, so nothing can be attributed | closes without delivering |

Only `planned`, `sending`, `sent` and `answered` own their conversation. While
one of them exists, a second `start` in the same conversation is refused with
`RLY421`: two live questions in one chat is exactly how answers get mixed up.

## The automation, and why it is temporary

There is no scheduler in this repository, and no permanent automation. Each
request gets one Orca automation, planned by `-Mode plan`, created only when the
operator asks for it after a confirmed send, and removed once the answer is
handed back (or at the documented deadline, or on any other terminal state):

```
orca automations create --bot <bot> --name "relay <request>" \
  --trigger "*/1 * * * *" \
  --precheck "pwsh -NoProfile -File <repo>/scripts/Relay-Tracked.ps1 -ConfigPath <cfg> -Precheck -RequestId <id>" \
  --precheck-timeout 60 \
  --prompt "Run exactly this one relay tick, and do nothing else: ... -Tick -RequestId <id> -Execute -Json ..." \
  --runs-in new --results-to none --json
```

The tick is deliberately silent. `--runs-in new` gives every run a fresh
conversation and `--results-to none` posts nothing anywhere, because a
one-minute run that reported into a chat would fill it, and the answer is handed
back by the reply call to the original message, not by whatever the scheduled
run says. The run's only jobs are the tick, the evidence in the local store, and
taking its own automation away.

That order matters and is enforced in code: the handback outcome is written to
the store **before** the removal call, because `orca automations remove` deletes
the automation together with its run history, so after removal the local record
is the only evidence left.

`orca automations trigger-options` was checked on the installed Orca (1.4.304):
there is **no** web-page-reply event — Slack, GitHub, Linear, Gmail and calendar
events, plus schedules, are the only starts. A scheduled tick is therefore the
only way to notice a web answer, which is why the trial is built on cron.

The precheck is the safety net for a leaked automation: it exits non-zero as
soon as the request is finished, so even an automation that could not be removed
becomes an inert skip instead of a loop.

## Configuration

```json
{
  "worktree": "all",
  "tracking": {
    "storePath": "",
    "bot": "relay",
    "schedule": "*/1 * * * *",
    "deadlineMs": 900000,
    "lateGraceMs": 300000,
    "settleTicks": 1,
    "markerPrefix": "RELAY",
    "runsIn": "new",
    "resultsTo": "none",
    "instruction": "... {marker} ..."
  },
  "targets": {
    "Dot": {
      "urlPrefix": "https://web-dot.example/chat/conversation-id",
      "composer": { "roleRegex": "^textbox$", "nameRegex": "Message Dot" },
      "reply":   { "expression": "..." },
      "observe": {
        "readExpression": "(() => { ... return JSON.stringify({ turns, answers, complete, streaming, send }); })()",
        "conversationRegex": "/chat/(?<conversation>[^/?#]+)",
        "conversationGroup": 1
      }
    }
  }
}
```

`tracking` is the opt-in switch. Without it the file is a raw config and the
tracked entry point refuses it (`RLY400`); with it, the raw one-shot refuses the
file (`RLY115`) rather than quietly ignoring the block.

| key | meaning | default |
| --- | --- | --- |
| `storePath` | where the local request store lives | `%LOCALAPPDATA%\orca-ai-relay\tracked` on Windows, `~/.local/state/orca-ai-relay-tracked` elsewhere; `ORCA_RELAY_TRACK_STORE` overrides |
| `bot` | Orca bot the temporary automation runs as | required before an automation plan can be built |
| `schedule` | cron for that automation | `*/1 * * * *` |
| `deadlineMs` | how long an answer is waited for | 900000 (15 min) |
| `lateGraceMs` | how long a late answer is still collected after the deadline | 300000 (5 min) |
| `settleTicks` | consecutive identical reads that prove the answer stopped changing | 1 |
| `markerPrefix` | marker word, letters and digits only | `RELAY` |
| `runsIn` | where a tick runs: `new`, `chat` or `chat:<id>` | `new` |
| `resultsTo` | where a tick's own result goes: `none`, `chat` or `thread` | `none` |
| `instruction` | the appended line; must contain `{marker}` | see above |
| `tickCommand` | override for the tick the automation runs; may use `{id}`, `{config}`, `{script}` | the repository's own tick |

Each destination needs its own `observe` block. `readExpression` runs in the
page and must return (or JSON-encode) an object with:

- `turns` — the user messages, oldest first;
- `answers` — the assistant messages, oldest first;
- `complete` — optional, a trustworthy "this answer is finished" signal;
- `streaming` — optional, true while the page is still writing;
- `send` — optional, `{ "status": "ok" | "quota_exceeded" | "disabled" | "ambiguous", "detail": "..." }`.

`conversationRegex` picks the conversation key out of the tab URL (whole match
if it has no capture group, group 1 otherwise, or the group `conversationGroup`
names). Only a hash of destination plus key is stored — never the URL.

## Commands

```powershell
# resolve only: destination, tab, conversation fingerprint, marker, plan
./scripts/Relay-Tracked.ps1 -ConfigPath ./relay.tracked.json -Mode start -Destination Dot -BodyFile ./message.txt

# send once, confirm the marker turn, then create the one temporary automation
./scripts/Relay-Tracked.ps1 -ConfigPath ./relay.tracked.json -Mode start -Destination Dot `
    -BodyFile ./message.txt -Source orchestration -MessageId <message-id> -Execute -CreateAutomation

# what the automation runs, every minute
./scripts/Relay-Tracked.ps1 -ConfigPath ./relay.tracked.json -Mode tick -RequestId <request> -Execute -Json

# the automation's precheck: exit 0 while the request still needs ticks
./scripts/Relay-Tracked.ps1 -ConfigPath ./relay.tracked.json -Mode precheck -RequestId <request>

./scripts/Relay-Tracked.ps1 -ConfigPath ./relay.tracked.json -Mode status
./scripts/Relay-Tracked.ps1 -ConfigPath ./relay.tracked.json -Mode plan -RequestId <request>
./scripts/Relay-Tracked.ps1 -ConfigPath ./relay.tracked.json -Mode abandon -RequestId <request> -Execute
./scripts/Relay-Tracked.ps1 -ConfigPath ./relay.tracked.json -Mode rebind -RequestId <request> -Execute
```

`-Source orchestration` hands the answer back with
`orca orchestration reply --id <original message> --body-file <answer>`, which
returns a receipt — the only handback path a script can confirm. `bot-thread`
uses `orca bot reply --text-file`. Any other origin has no reply call this trial
can make and confirm: with the default silent tick the answer is written to the
local answer file and reported by `-Mode status`. Setting `tracking.resultsTo`
to `chat` instead routes it through the automation run's own final message — and
then the chat gets a message on every tick, which is why it is not the default.
Either way the record says `verifiable: false`.

## Failure modes, and what each one does

| situation | behaviour |
| --- | --- |
| the composer still holds text after submit | `RLY200`: send unconfirmed, no resend, state stays `sending` |
| the marker turn never appears after submit | `RLY431`: `uncertain_dispatch`, no resend, no automation |
| the page reports quota, disabled or ambiguous send | `RLY429`: `send_rejected`, no resend, no fallback destination |
| the same conversation already has a live request | `RLY421`: refused, the outstanding request is named |
| the tab was reopened (new page id, same conversation) | re-bound automatically by fingerprint |
| the tab now shows another conversation | `RLY424`: refused; `-Mode rebind` is the operator's decision |
| the marker turn was edited or deleted | `manual_intervention`, nothing delivered |
| a newer user turn appeared after ours | `superseded`, nothing delivered |
| the answer stops changing but the page gives no signal | completes after `settleTicks`+1 identical reads, recorded with `pageSignal: false` |
| the page reports `streaming: true`, or the marker is not the last line | keeps waiting |
| two different answers carry the marker | never concatenated, never delivered; reported as ambiguous |
| the deadline and late grace both pass | `timed_out`, terminal, no resend, automation removed |
| an answer arrives after the deadline | one documented recovery read with `-Late` |
| the process dies mid-send | next tick proves the turn or closes as `uncertain_dispatch` |
| the store cannot be read | `RLY425`: refused; `state.json.bak` beside it is the last good copy |
| the temporary automation cannot be removed | recorded, retried on the next tick, and the precheck makes it inert |

## What is verified, and what is not

Verified offline, on this machine, with fakes: everything in the table above,
79 cases in `tests/Run-Tracked-Tests.ps1`, plus the raw suite and the data
audit. Verified by reading the installed CLI (`orca 1.4.304`):
`orca automations create|edit|remove|list|show|trigger-options --help`, and
`orca orchestration reply --help` (`--id`, `--body-file`, `--from`).

Verified at runtime, on this machine, with an isolated throwaway automation that
touched no website and no external chat — a real Orca cron `* * * * *`
automation created with `--runs-in new --results-to none`, scheduled for
19:36:00 and dispatched at 19:36:04. Its own run first recorded its evidence,
then removed its own exact id and got `ok:true, removed:true` back; an
independent lookup then found it absent and every other rule unchanged. So:

- a scheduled run of a bot **can** create and remove a real automation on an
  exact id, in that order;
- `--runs-in new` together with `--results-to none` is a working pair, which is
  what the trial now plans by default;
- removal takes the automation and its run history with it, so the local store
  must hold the outcome first. The trial saves before removing, and a test
  asserts the record already says `delivered` at the moment the removal call
  arrives.

A read-only `orca automations list --json` also confirmed the listing envelope
the trial reads (`result.automations[].{id,name}`). Because of that, an
unreadable id in the create reply is no longer a dead end: the trial looks the
automation up by the unique name the request owns, and only stops loudly when
nothing — or more than one automation — carries that name.

**Still not verified at runtime.** Each one is a step of the live trial below:

1. That `orca automations create --json` returns the new id where
   `Read-TrackingAutomationId` looks for it. The name lookup above is the
   fallback, and it only works if the create really landed, so this is a
   cosmetic unknown rather than a blocker.
2. That `orca orchestration reply --id <message>` from a scheduled run, with
   `--from` set to the asking handle, wakes the original chat — help text says a
   reply returns to its sender by itself, and the receipt is the confirmation
   this trial relies on. **This is the one remaining end-to-end unknown.**
3. That `--precheck` exits behave as documented (0 continues, anything else
   skips) on this Orca build. The isolated smoke test did not exercise a
   precheck.
4. That `--missed-run-grace-minutes` is needed at all: a one-minute schedule on
   a sleeping machine can miss runs, and this trial does not set the grace
   window yet.
5. Any page-specific expression: `readExpression`, `conversationRegex`, and the
   `complete`/`streaming` signals are per-site and must be measured by hand on
   the real page. Without them the trial still works, but completion falls back
   to quiescence, which is weaker against a streaming pause.
6. Whether the page ever renders the instruction into the assistant answer as a
   quote. If it does, the marker can appear twice; the trial then refuses the
   answer instead of delivering half of it.
7. Whether an explicit `--results-to chat` is wanted at all. It works as a
   setting, but it means the chat gets a message every minute, so the default is
   silence and an answer with a chat origin is kept in the local answer file
   until someone reads it.

## A small, safe live trial

Nothing below happens on its own: the send and the automation creation are the
operator's, each is reversible, and the scheduled tick stays silent.

1. **Prepare.** One Orca bot (`orca bot create --offer --name relay …`), one
   already signed-in web chat tab, and `relay.tracked.json` copied from
   `templates/relay.tracked.example.json` with the real `urlPrefix`,
   `conversationRegex`, composer name and `readExpression` filled in. Measure
   `readExpression` by hand first (`orca eval --page <id> --expression '…'`) and
   confirm it returns turns, answers and, if the page has one, a completion
   signal. Use a short `deadlineMs` for the trial, for example `120000`.
2. **Resolve only.** `-Mode start` without `-Execute`. Types nothing. Check the
   destination, the tab, the conversation fingerprint, the marker and the prompt
   file.
3. **Send once, no automation.** `-Mode start -Execute` with
   `-Source orchestration -MessageId <id>` and no `-CreateAutomation`. This
   proves the send, the marker turn confirmation and the store, with no
   scheduler involved. Watch the page: the question must appear exactly once.
4. **Poll by hand.** `-Mode tick -RequestId <request>` (read-only) until it says
   `answered`, then `-Mode tick -Execute` to hand the answer back and confirm the
   receipt on the originating chat.
5. **Add the automation.** `-Mode plan -RequestId <request>` prints the exact
   `orca automations create` line. Create it (or re-run step 3 with
   `-CreateAutomation`), then confirm it with `orca automations list` and
   `orca automations runs --id <automation>`. Nothing appears in any chat: that
   is the point of `--results-to none`.
6. **Watch one full request end to end.** The answer arrives on the originating
   message (`-Mode status` says `delivered`, with the reply receipt recorded),
   `orca automations list` no longer shows the automation, and `-Mode status`
   shows `automationRemoved: true`. This is the step that settles the one
   remaining unknown, the cross-chat reply from a scheduled run. If anything
   else fails, stop there: the request is still safe, nothing is resent.
7. **Abort at any time.** `-Mode abandon -RequestId <request> -Execute`, then a
   tick (or `orca automations remove <id>` by hand) to take the automation away.
8. **Break it on purpose.** Delete the question with the marker by hand, and
   confirm the trial closes as `manual_intervention` without delivering, and
   removes its automation. That is the failure mode most likely to appear in
   real use.
