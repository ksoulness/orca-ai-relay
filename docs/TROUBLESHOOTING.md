# Troubleshooting

Every failure carries a code. Match the code, apply the fix, and re-run the
resolve form before using `-Send` again.

Start with the cheapest check after any config edit — it reads the file and
touches no page:

```powershell
pwsh -NoProfile -File .\scripts\Relay-OneShot.ps1 -ConfigPath .\relay.json -ListDestinations
```

## `RLY110`: the destination is not configured

The name in `-Destination` is not one of the names under `targets`. The message
lists what is configured. Three usual causes:

- the name is a shortened or extended form of a real one (`gp`, `gpt2`,
  `Muse网页 chat`): names match whole, so use the exact key;
- the destination was removed from the file: re-add the entry, or use the name
  that replaced it;
- the run is still using an old config path: check `-ConfigPath`.

Nothing falls back to another destination, so this refusal typed nothing and
sent nothing.

## `RLY112`: several destinations and no name

With more than one destination configured, every run must say which one:

```powershell
... -BodyFile .\message.txt -Destination gpt
```

If the request did not say which destination to use, ask — do not pick one, and
do not add a default to the file just to make the call go through.

## `RLY113`: both a `targets` map and a `dot` block

The file is half-way through a migration, and the relay will not guess which
shape is meant. Move the `dot` block into `targets` under the name you want
(with `composer`, `send` and `reply` inside it) and delete the old top-level
blocks, or go back to the single-`dot` shape.

## `RLY115`: an unknown, renamed or removed key

The message names the key and the block it sits in. Either the key was renamed
or the setting is not supported — nothing is silently ignored, by design. Compare
against the field tables in [HOWTO.md](HOWTO.md) and fix the spelling or remove
the key. Note that `composer`, `send` and `reply` belong *inside* a destination
in the `targets` shape, not at the top level.

## `RLY116`: `targets` is empty

The file lists no destinations, so there is nowhere to carry a message. Add at
least one entry, or use the single-`dot` shape.

## `RLY117`: a destination name is not usable

The key is empty, or has surrounding whitespace (`" gpt"`) or control
characters. Fix the key itself; do not paper over it in the caller, because the
name is what a run has to match exactly.

## `RLY102`: the file is not valid JSON

Besides ordinary syntax mistakes, this is also the refusal for two destinations
whose names differ only by letter case (`Dot` and `dot`): they could not be told
apart reliably, so the file is rejected. Rename one.

## `RLY012`: no tab matches the destination's URL prefix

That destination's signed-in chat tab is not open, or its `urlPrefix` does not
match how the page really addresses itself. Other destinations' tabs are never
considered in its place.

```powershell
orca tab list --worktree all --json
```

Compare the tab's `url` with that destination's `urlPrefix` character by
character, including the scheme and any trailing slash. Widen `worktree` to
`all` if the tab lives in a different worktree from the bot.

## `RLY013`: several tabs match

Two conversations are open under the same destination prefix, which is exactly
the case that must never be guessed. Copy the right `browserPageId` into that
destination's `pageId`, or narrow the search with its `worktreeId`.

## `RLY010`: the pinned page id is not open

The tab was closed or replaced, and page ids do not survive a re-open.
Re-discover the tab and update that destination's `pageId`, or clear it and rely
on a unique URL prefix.

## `RLY014`: the tab moved

Something navigated the tab elsewhere between selection and typing. Re-run the
resolve form. If the page keeps navigating on its own, treat that as a stop
condition and report it instead of pinning harder.

## `RLY020` or `RLY022`: the composer is not identifiable, or is ambiguous

The accessible names changed, or the page exposes several text boxes. Look at
the current refs:

```powershell
orca snapshot --page <id> --interactive --compact --json
```

Adjust **that destination's** `composer.roleRegex` and `composer.nameRegex`. If
several legitimate matches remain, set its `composer.index` to the intended one.
Never loosen the regex so far that it also matches a search box, and never copy
one destination's composer settings onto another chat "because they look alike".

## `RLY200`: the send was unconfirmed

The message box still held text after submit, so nothing was resent and nothing
was relayed. Usual causes: the submit key is not the page's send action, or the
page needs its send button clicked. Fix by either:

- changing that destination's `send.key` to the key that page listens for, or
- setting its `send.ref` to the send button's snapshot ref, which switches the
  relay to `orca click`.

Do not "retry once" by hand: a resend can deliver the same message twice.

## `RLY300`: no new answer

The chat did not reply within that destination's `reply.timeoutMs`, or its
`reply.expression` still returns the old text. Re-run the expression by hand
with `orca eval` and check that it returns only the last answer. Also confirm the
page itself finished thinking rather than waiting on you.

## `RLY301`: the answer kept changing

The text was still growing when the deadline hit. Raise that destination's
`reply.settleMs` and `reply.timeoutMs`. Nothing was relayed, and nothing should
be: a half-written answer is not an answer.

## `RLY302`: the answer was empty

The expression returned nothing usable. Usually a selector that no longer
matches the page, or a reply rendered in a different element.

## `RLY030`: orchestration reply without a message id

`-Source orchestration` must be given `-MessageId` with the id of the message
that asked for the forward, otherwise the answer has nowhere exact to go. Do not
work around it by using `stdout` for an orchestrated request: the requester
would never see the answer.

## `RLY050` to `RLY053`: an Orca CLI call failed

The message includes the failing command and its own output. Typical causes:
Orca is not running, the page id is stale, or the tab was closed between steps.
Re-open the tab, then re-run the resolve form.

## The answer arrived, but the wrong place got it

Check the `-Source` used. An orchestrated request must answer its own message
id; a thread request must use `bot-thread`; a person chatting with the bot needs
`stdout` and the bot's own reply text. The relay never forwards an answer to a
second place, so re-sending is a new decision by the person, not a retry.

## The answer came from the wrong chat

That is a bug worth stopping for. Check that the destination named on the command
line is the destination you meant, that its `urlPrefix` is specific enough (a
bare host matches every conversation on that host), and that the entry does not
carry another chat's `pageId`. Then re-run the resolve form and confirm which
page it names before sending anything else.

## Nothing works and the page looks different

Stop. A changed page, a sign-in wall or a new layout is a reason to re-read the
tab and the snapshot and to update that destination deliberately, not to loosen
the selection rules.
