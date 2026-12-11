# How to set up and use a dot relay bot

This walks through one complete setup on a machine that already runs Orca with
bots, and then through the daily one-shot flow. Everything here is local: no
account is created, nothing is published, and no credentials are handled.

## 0. Before you start

Check three facts, in this order:

```powershell
orca --version                                  # expects 1.4.x
orca bot list --json                           # bots work on this machine
orca tab list --worktree all --json            # your signed-in chat tab is visible
```

The tab you plan to use must already be signed in. This template deliberately
contains no login flow: if the page asks for a sign-in, that is a stop
condition, not a step to automate.

## 1. Create the bot

Propose a stock Codex bot from a chat; Orca shows your owner a card and creates
nothing until it is accepted.

```powershell
orca bot create --offer --name "Dot Relay" --purpose "Carries one message to one signed-in web chat tab and carries the answer back." --agent codex
```

`--agent codex` is what makes it a stock Orca Codex bot. Your owner can change
the model or effort on the card before accepting.

## 2. Install the behaviour contract

Copy the template over the new bot's `SOUL.md`:

```powershell
Copy-Item .\templates\SOUL.md "$HOME\.orca\bots\dot-relay\SOUL.md"
```

Leave `AGENTS.md`, `CLAUDE.md` and `bot.json` alone — Orca writes those and
rewrites any edits. Store anything extra in `MEMORY.md` or `memory/`.

## 3. Choose and pin the tab

List tabs across every worktree, because the signed-in chat often lives in a
different worktree from the bot's own folder:

```powershell
orca tab list --worktree all --json
```

Each tab carries `browserPageId`, `url`, `title`, `worktreeId` and
`profileId`. Copy three values into your `dot-relay.json`:

| field | from | why |
| --- | --- | --- |
| `dot.urlPrefix` | the tab's `url`, cut before any conversation-specific tail | cheap, stable filter |
| `dot.pageId` | the tab's `browserPageId` | pins one tab even when several match |
| `dot.worktreeId` | the tab's `worktreeId` | keeps another worktree's tab out of reach |

Set `worktree` to `all` to search every worktree, or to a specific selector to
search only that one.

Selection is strict on purpose: one surviving tab or an error. If you leave
`pageId` empty and two tabs match, the relay refuses and names both.

## 4. Teach it the message box

Snapshot the pinned tab and read the ref map:

```powershell
orca snapshot --page <browserPageId> --interactive --compact --json
```

The `result.refs` map gives each element a `role` and a `name`. Find the
composer, then describe it in config:

```json
"composer": { "roleRegex": "^textbox$", "nameRegex": "Message", "index": null }
```

Rules:

- `roleRegex` and `nameRegex` are matched against the snapshot's `role` and
  `name`, as regular expressions.
- If two elements match, the relay refuses and prints both. Set `index` to the
  zero-based position among the matches to choose deliberately.
- If a chat has no accessible name on its composer, use a broader `nameRegex`
  (or an empty string to accept any name) plus an explicit `index`.

## 5. Teach it where the answer appears

`reply.expression` is a page-context expression that returns the text of the
**last** answer as a string. It must be plain data extraction — no clicks, no
network calls, nothing that acts on the page.

A shape that works on many assistant-style chat pages:

```js
(() => {
  const nodes = document.querySelectorAll('[data-message-author-role="assistant"]');
  if (!nodes.length) return '';
  return nodes[nodes.length - 1].innerText;
})()
```

Adapt the selector to your page. Test it by hand before wiring it up:

```powershell
orca eval --page <browserPageId> --expression "<your expression>" --json
```

The relay compares this value before the send with the value after it, so a
stale answer in the transcript can never be mistaken for the new one.

Timing fields, all optional:

| field | default | meaning |
| --- | --- | --- |
| `reply.settleMs` | 3000 | the answer must stay unchanged this long to count as finished |
| `reply.pollMs` | 2000 | how often to re-read the page |
| `reply.timeoutMs` | 240000 | give up after this long |

## 6. Resolve before you send

Put the message body in a file, one file per message, and run without `-Send`:

```powershell
pwsh -NoProfile -File .\scripts\Relay-OneShot.ps1 -ConfigPath .\dot-relay.json -BodyFile .\message.txt
```

It prints the selected page, the composer ref, the reply target, and the exact
command sequence it would run — and types nothing. Run this whenever the
machine, the tab or the page has changed.

## 7. Send once

```powershell
pwsh -NoProfile -File .\scripts\Relay-OneShot.ps1 -ConfigPath .\dot-relay.json -BodyFile .\message.txt -Send
```

Where the answer goes is decided by `-Source`:

| situation | flags |
| --- | --- |
| an Orchestration message asked for this | `-Source orchestration -MessageId <that message id>` |
| a thread or issue woke the run | `-Source bot-thread` |
| a person is talking to the bot in its chat | `-Source stdout` |

`-Source orchestration` answers the original message with
`orca orchestration reply --id <id> --body-file <file>`, so the requester is the
one who gets it. `-Source bot-thread` uses `orca bot reply --text-file`.
`-Source stdout` sends no mail at all and prints the answer for the bot's own
turn, which is how a relay bot answers the person who is chatting with it.

Useful extras: `-ReplyPath .\reply.txt` keeps the answer at a known path,
`-From <handle>` sets the caller handle on the reply, `-Json` prints the whole
result as JSON.

## 8. Confirm what happened

Exit codes are the transport status:

| code | meaning |
| --- | --- |
| 0 | answer relayed |
| 2 | config or selection problem; nothing was typed |
| 3 | send unconfirmed; nothing was resent and nothing relayed |
| 4 | no settled answer (timeout, empty, or still changing); nothing relayed |

The bot's own rule is the same one this script enforces: report the transport
status and stop. Never re-send, never summarise, never guess.

## 9. Daily use as a bot

A reasonable bot loop, in the bot's own words:

1. Read the message body it was asked to forward.
2. Write it verbatim to `message.txt`.
3. Run the resolve form; if it fails, report the transport status and stop.
4. Run the `-Send` form with the `-Source` that matches who asked.
5. If the exit code is 0 and `-Source stdout`, its reply to the person is
   exactly the answer text.

## Notes that save time

- `fill --value-stdin` drops one trailing newline. Do not rely on a trailing
  blank line surviving.
- Pass the body as a file (`-BodyFile`) rather than `-Body`; a file needs no
  quoting and keeps multi-line text byte-exact.
- One file, one message. Never put two requests in one body: the dot sees one
  message and answers once.
