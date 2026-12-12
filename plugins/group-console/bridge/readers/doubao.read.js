// doubao page reader, adapted from this machine's own live96 tracked-trial config
// (targets.Doubao.observe.readExpression). Selectors only: no URLs, no paths, no
// credentials. One correction over the original: the site's search-status chrome
// ("搜索 N 个关键词…") is not part of the answer body, so that leading block is
// STRIPPED instead of being glued onto the reply - and the message is kept. The
// earlier version dropped such a message entirely, which silently threw away the
// whole answer whenever Doubao searched the web before answering (measured on the
// live page: an answer existed, the reader reported none, the job said
// deadline_exceeded).
(() => { const ms = [...document.querySelectorAll('[data-testid="message_content"]')]; const txt = n => { if (!n) return ''; const a = (n.innerText || '').trim(); return a || (n.textContent || '').trim(); }; const chromeLine = /^\s*搜索\s*\d+\s*个关键词[^\n]*\n?/; const users = [], answers = [], answerTurns = []; let turn = -1; for (const m of ms) { const b = m.querySelector('[data-container-type="block-v2"]') || m; if (m.hasAttribute('data-send-message-boundary')) { users.push(txt(b)); turn++; } else { const body = txt(b).replace(chromeLine, '').trim(); if (body === '') { continue; } if (turn >= 0) { answers.push(body); answerTurns.push(turn); } } } return JSON.stringify({ turns: users, answers: answers, answerTurns: answerTurns }); })()
