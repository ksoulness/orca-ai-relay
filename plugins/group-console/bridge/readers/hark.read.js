// Hark page reader, adapted from this machine's own live96 tracked-trial config
// (targets.Hark.observe.readExpression). Selectors only: no URLs, paths or
// credentials.
//
// Hark's inner bubbles look identical (the same build-hashed class, no speaker
// attribute), so the ROLE is read from the measured row structure instead:
//
//   * a row is a MESSAGE row when it carries `data-message-id`;
//   * inside it, `[data-testid="bubble-wrap-host"]` is the assistant body;
//   * `[data-testid="message-text"]` with no card is the operator's own text;
//   * `[data-testid="summary-card"]` is Hark's own summary card for that turn.
//
// Two corrections over the original expression, both from the ownership spec:
//   * an answer is only reported when the page has already shown the user turn it
//     belongs to - it is never attributed to "turn 0" as a fallback;
//   * rows are de-duplicated by their own `data-message-id`, so a re-rendered row
//     cannot be counted twice.
(() => {
const BLOCK_DISPLAY = /^(block|flow-root|list-item|table|table-row|table-row-group|table-caption|flex|grid)$/;
const PRE_SPACE = /^(pre|pre-wrap|pre-line|break-spaces)$/;
function styleOf(el, property) {
    try { const s = getComputedStyle(el); return s ? String(s[property] || '').toLowerCase() : ''; } catch (e) { return ''; }
}
function blocksOf(root) {
    const lines = []; let current = '';
    const flush = () => { const line = current.replace(/[ \t]+$/g, '').replace(/^[ \t]+/g, ''); if (line !== '') lines.push(line); current = ''; };
    const pushText = (raw, pre) => {
        if (!raw) return;
        if (pre) { raw.split(/\r\n|\r|\n/).forEach((part, i) => { if (i > 0) flush(); current += part; }); return; }
        const collapsed = raw.replace(/\s+/g, ' ');
        if (collapsed !== '') current += collapsed;
    };
    const walk = node => {
        if (node.nodeType === 3) { pushText(node.nodeValue || '', PRE_SPACE.test(styleOf(node.parentElement || node, 'whiteSpace'))); return; }
        if (node.nodeType !== 1) return;
        const tag = String(node.tagName || '').toLowerCase();
        if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') return;
        const display = styleOf(node, 'display');
        if (display === 'none') return;
        if (styleOf(node, 'visibility') === 'hidden') return;
        if (tag === 'br') { flush(); return; }
        const isBlock = BLOCK_DISPLAY.test(display);
        if (isBlock) flush();
        for (const child of node.childNodes) walk(child);
        if (isBlock) flush();
    };
    walk(root); flush(); return lines;
}
// A virtualised page returns an empty `innerText` for a message that is off
// screen while its `textContent` survives, so the same three-step fallback the
// tracked trial measured is used here: rendered text, then rendered blocks, then
// raw text content. Nothing is invented, and formatting is kept when it exists.
const textOf = node => {
    if (!node) return '';
    let rendered = '';
    try { rendered = (node.innerText || '').trim(); } catch (e) { rendered = ''; }
    if (rendered !== '') return rendered;
    const blocks = blocksOf(node);
    if (blocks.length > 0) return blocks.join('\n');
    try { return (node.textContent || '').replace(/\s+/g, ' ').trim(); } catch (e) { return ''; }
};
const messageOf = textOf;
const listFrom = el => {
    const ordered = /^ol$/i.test(String(el.tagName || ''));
    const items = [...el.querySelectorAll(':scope > li')].map(li => messageOf(li)).filter(t => t !== '');
    const marked = items.some(t => /^\s*(\d+[.)]|[-*•])\s+/.test(t));
    let start = 1;
    const attr = el.getAttribute ? el.getAttribute('start') : null;
    if (attr && /^\d+$/.test(attr)) start = parseInt(attr, 10);
    return { kind: 'list', ordered, numbered: marked, start, items, values: [] };
};
const summaryBlocksOf = root => {
    const out = [];
    const walk = node => {
        for (const child of node.children || []) {
            if (/^(ol|ul)$/i.test(String(child.tagName || ''))) { out.push(listFrom(child)); continue; }
            const inner = child.querySelector ? child.querySelector('ol, ul') : null;
            if (inner) {
                const before = textOf(child).replace(textOf(inner), '').trim();
                if (before) out.push({ kind: 'text', text: before });
                out.push(listFrom(inner));
                continue;
            }
            const text = textOf(child);
            if (text !== '') out.push({ kind: 'text', text });
        }
    };
    walk(root);
    return out;
};

// Rows nest: an element carrying `data-message-id` can sit inside another. Each
// candidate is resolved to its OUTERMOST row and de-duplicated by that row's own
// id, so one message is counted exactly once and a nested node never replaces the
// real row.
const rows = [];
const seen = new Set();
for (const candidate of document.querySelectorAll('[data-message-id]')) {
    const row = candidate.closest('[data-message-id]') || candidate;
    const id = row.getAttribute('data-message-id') || '';
    if (id !== '' && seen.has(id)) continue;
    if (id !== '') seen.add(id);
    rows.push(row);
}
const turns = [];
const answers = [];
const answerTurns = [];
const summaryCards = [];
let turn = -1;
for (const row of rows) {
    const card = row.querySelector('[data-testid="summary-card"]');
    const host = row.querySelector('[data-testid="bubble-wrap-host"]');
    const userEl = row.querySelector('[data-testid="message-text"]');
    if (host) {
        // Never attribute an answer to turn 0 when no user turn is visible: it is
        // dropped instead, so a virtualised page cannot invent ownership.
        if (turn >= 0) { answers.push(textOf(host)); answerTurns.push(turn); }
    } else if (userEl && !card) {
        turns.push(textOf(userEl));
        turn += 1;
    }
    if (card) {
        const titleEl = card.querySelector('p');
        const preview = card.querySelector('[data-testid="summary-preview"]') || card;
        const blocks = [];
        const title = titleEl ? textOf(titleEl) : '';
        if (title) blocks.push({ kind: 'text', heading: false, text: title });
        for (const block of summaryBlocksOf(preview)) {
            if (title && block.kind === 'text' && block.text === title) continue;
            blocks.push(block);
        }
        const lists = blocks.filter(b => b.kind === 'list').map(b => b.items);
        summaryCards.push({ turn: turn < 0 ? 0 : turn, title: title, lists: lists, blocks: blocks });
    }
}
return JSON.stringify({ turns: turns, answers: answers, answerTurns: answerTurns, summaryCards: summaryCards });
})()
