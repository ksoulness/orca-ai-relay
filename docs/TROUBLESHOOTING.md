# Troubleshooting

Every failure carries a code. Match the code, apply the fix, and re-run the
resolve form before using `-Send` again.

## `RLY012`: no tab matches the URL prefix

The signed-in chat tab is not open, or `dot.urlPrefix` does not match how the
page really addresses itself.

```powershell
orca tab list --worktree all --json
```

Compare the tab's `url` with `dot.urlPrefix` character by character, including
the scheme and any trailing slash. Widen `worktree` to `all` if the tab lives in
a different worktree from the bot.

## `RLY013`: several tabs match

Two conversations are open under the same prefix, which is exactly the case
that must never be guessed. Copy the right `browserPageId` into `dot.pageId`, or
narrow the search with `dot.worktreeId`.

## `RLY010`: the pinned page id is not open

The tab was closed or replaced, and page ids do not survive a re-open.
Re-discover the tab and update `dot.pageId`, or clear it and rely on a unique
URL prefix.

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

Adjust `composer.roleRegex` and `composer.nameRegex`. If several legitimate
matches remain, set `composer.index` to the intended one. Never loosen the regex
so far that it also matches a search box.

## `RLY200`: the send was unconfirmed

The message box still held text after submit, so nothing was resent and nothing
was relayed. Usual causes: the submit key is not the page's send action, or the
page needs its send button clicked. Fix by either:

- changing `send.key` to the key that page listens for, or
- setting `send.ref` to the send button's snapshot ref, which switches the relay
  to `orca click`.

## `RLY300`: no new answer

The dot did not reply within `reply.timeoutMs`, or `reply.expression` still
returns the old text. Re-run the expression by hand with `orca eval` and check
that it returns only the last answer. Also confirm the page itself finished
thinking rather than waiting on you.

## `RLY301`: the answer kept changing

The text was still growing when the deadline hit. Raise `reply.settleMs` and
`reply.timeoutMs`. Nothing was relayed, and nothing should be: a half-written
answer is not an answer.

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

## Nothing works and the page looks different

Stop. A changed page, a sign-in wall or a new layout is a reason to re-read the
tab and the snapshot and to update the config deliberately, not to loosen the
selection rules.
