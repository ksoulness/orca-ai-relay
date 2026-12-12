// dot page reader, adapted from this machine's own live96 tracked-trial config
// (targets.Dot.observe.readExpression). Site selectors only: no URLs, no paths,
// no credentials. Bundled here so the group console reads the same DOM the
// tracked trial already verified on the live page.
(() => {
// One message as text, rebuilt from rendered boundaries instead of from a raw
// string concatenation.
//
// Why this file exists
// --------------------
// A virtualised chat page renders nothing for a message that is off screen: the
// element is still in the DOM, but `innerText` comes back empty and only
// `textContent` survives. `textContent` has no notion of layout, so it glues
// neighbouring block elements together with no separator at all - a numbered
// list comes back as one enormous line. Measured on a real page, 70 items ended
// up inside a single 638-character line, which reads like a content shortfall
// when it is only a missing line break.
//
// So this helper reports a message as `{ text }` when the page can render it, and
// as `{ blocks }` when it cannot - an array of the lines the page's own
// boundaries still imply. The tracked relay joins those blocks with exactly one
// newline each (`Join-TrackingBlocks` in scripts/Relay-Tracked.psm1), so the
// joining policy is tested on the PowerShell side and this file answers one
// question only: where did the renderer put a line break?
//
// The rule, in one sentence: a block-level box or a <br> is a line boundary;
// ordinary whitespace in the source is not.
//
// Usage, inside an `observe.readExpression` (paste the definitions above the
// expression body; the expression itself is an expression, not a module):
//
//     return JSON.stringify({
//       turns: [...document.querySelectorAll(USER)].map(messageOf),
//       answers: [...document.querySelectorAll(ANSWER)].map(messageOf),
//       answerTurns: /* which user turn each answer belongs to */,
//     });
//
// Pre-formatted text keeps its own newlines: when the computed `white-space` is
// one of the `pre` family, a text node is split on its newlines verbatim instead
// of being collapsed, so nothing is invented and nothing is lost.

const BLOCK_DISPLAY = /^(block|flow-root|list-item|table|table-row|table-row-group|table-caption|flex|grid)$/;
const PRE_SPACE = /^(pre|pre-wrap|pre-line|break-spaces)$/;

function pageTextStyle(el, property) {
    try {
        const style = getComputedStyle(el);
        return style ? String(style[property] || '').toLowerCase() : '';
    } catch (e) {
        return '';
    }
}

// The lines of one element, taken from its own rendered boundaries.
function blocksOf(root) {
    const lines = [];
    let current = '';

    const flush = () => {
        const line = current.replace(/[ \t]+$/g, '').replace(/^[ \t]+/g, '');
        if (line !== '') { lines.push(line); }
        current = '';
    };

    const pushText = (raw, pre) => {
        if (!raw) { return; }
        if (pre) {
            // White-space is preserved by the renderer, so its newlines are real.
            raw.split(/\r\n|\r|\n/).forEach((part, index) => {
                if (index > 0) { flush(); }
                current += part;
            });
            return;
        }
        // Every other whitespace run collapses to a single space, which is what
        // the renderer does with it. It never becomes a line break.
        const collapsed = raw.replace(/\s+/g, ' ');
        if (collapsed !== '') { current += collapsed; }
    };

    const walk = node => {
        if (node.nodeType === 3) {
            pushText(node.nodeValue || '', PRE_SPACE.test(pageTextStyle(node.parentElement || node, 'whiteSpace')));
            return;
        }
        if (node.nodeType !== 1) { return; }
        const tag = String(node.tagName || '').toLowerCase();
        if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') { return; }
        const display = pageTextStyle(node, 'display');
        if (display === 'none') { return; }
        if (pageTextStyle(node, 'visibility') === 'hidden') { return; }
        if (tag === 'br') { flush(); return; }
        const isBlock = BLOCK_DISPLAY.test(display);
        if (isBlock) { flush(); }
        for (const child of node.childNodes) { walk(child); }
        if (isBlock) { flush(); }
    };

    walk(root);
    flush();
    return lines;
}

// What one turn or answer looks like in `observe.readExpression`.
function messageOf(el) {
    if (!el) { return { text: '' }; }
    let rendered = '';
    try { rendered = (el.innerText || '').trim(); } catch (e) { rendered = ''; }
    if (rendered !== '') { return { text: rendered }; }
    return { blocks: blocksOf(el) };
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { blocksOf, messageOf };
}

  const textOf = x => (x.blocks ? x.blocks.join('\n') : x.text);
  const arts = [...document.querySelectorAll('article.message-row')];
  const users = [], answers = [], answerTurns = [];
  let turn = -1;
  for (const a of arts) {
    const b = a.querySelector('.message-bubble-content');
    if (!b) continue;
    if (a.classList.contains('self')) { users.push(textOf(messageOf(b))); turn++; }
    else if (a.hasAttribute('data-dot-message')) { if (turn >= 0) { answers.push(textOf(messageOf(b))); answerTurns.push(turn); } }
  }
  // Two native signals this page owns, read only when it says them plainly:
  //   * the typing indicator (`.typing-indicator[data-visible="true"]`) means the page
  //     is generating right now - a dispatch must not stack another question on it;
  //   * the composer text, so a draft is never typed over.
  const typing = document.querySelector('.typing-indicator');
  const typingOn = typing ? String(typing.getAttribute('data-visible')) === 'true' : false;
  const composer = document.querySelector('div[role="textbox"][aria-label="消息"]');
  const composerText = composer ? String(composer.innerText || '').trim() : null;
  return JSON.stringify({
    turns: users,
    answers: answers,
    answerTurns: answerTurns,
    streaming: typingOn,
    composerText: composerText
  });})()
