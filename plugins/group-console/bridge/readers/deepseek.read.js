// One page read for the DeepSeek tab, for the group console's own use.
//
// Measured defect this file fixes (gt-38): the saved answer of a live reply read
//   "ANSWER TEXT.- / 2 / - / 3 / - / 9" (the trailing tokens are citation chips)
// because the answer body carries the site's citation chips (span.ds-markdown-cite
// holding one "- N" anchor each) and a plain innerText glue them into the prose. The
// chips are UI chrome: they are skipped here, at the DOM level, never by matching
// text. Paragraphs, list nesting and <pre> keep their own boundaries, and a list
// item carries the marker the page actually shows (a bullet for <ul>, a number for
// a decimal <ol>, indented by depth for nested lists).
//
// The plugin's contract: { turns: [string], answers: [string], answerTurns: [number],
// composerText, streaming, complete, pendingTurn }. Pairing stays the template's
// proven rule: an answer belongs to the user message rendered before it, and an
// answer with no such user message is dropped rather than given turn 0.
(() => {
  const CHROME = /(^|[\s.])(ds-markdown-cite|ds-markdown-citation|ds-icon)([\s.]|$)/
  const PRE_SPACE = /^(pre|pre-wrap|pre-line|break-spaces)$/
  const BLOCK = /^(block|flow-root|list-item|table|table-row|table-row-group|table-caption|flex|grid|contents)$/
  const DECIMAL = /^(decimal|decimal-leading-zero)$/

  const styleOf = (el, property) => {
    try {
      const style = getComputedStyle(el)
      return style ? String(style[property] || '').toLowerCase() : ''
    } catch (e) {
      return ''
    }
  }

  // Is this node chrome the reader must not print? Class-based, no text matching.
  const isChrome = (el) => {
    try {
      const cls = String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || '')
      if (CHROME.test(cls)) return true
      const tag = String(el.tagName || '').toLowerCase()
      return tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template' || tag === 'button' || tag === 'svg'
    } catch (e) {
      return false
    }
  }

  const attrOf = (el, name) => {
    try { return el && el.getAttribute ? el.getAttribute(name) : null } catch (e) { return null }
  }
  const intOf = (value) => {
    const parsed = parseInt(String(value === null || value === undefined ? '' : value), 10)
    return isNaN(parsed) ? null : parsed
  }

  // A list is content: its markers are what a reader sees, so they are written into
  // the line instead of being flattened away.
  const listLines = (listEl, depth) => {
    const lines = []
    const ordered = /^ol$/i.test(String(listEl.tagName || ''))
    const style = styleOf(listEl, 'listStyleType')
    const numbered = ordered && (style === '' || style === 'none' || DECIMAL.test(style))
    let counter = intOf(attrOf(listEl, 'start'))
    if (counter === null || counter < 0) counter = 1
    const pad = '  '.repeat(depth)
    for (const child of Array.from(listEl.children || [])) {
      const tag = String(child.tagName || '').toLowerCase()
      if (tag !== 'li') continue
      const explicit = intOf(attrOf(child, 'value'))
      if (explicit !== null && explicit > 0) counter = explicit
      const marker = numbered ? counter + '. ' : '• '
      const inner = linesOf(child, child, depth + 1).filter((line) => line !== '')
      if (inner.length === 0) { counter += 1; continue }
      lines.push(pad + marker + inner[0].replace(/^\s+/, ''))
      for (const extra of inner.slice(1)) lines.push(pad + '  ' + extra.replace(/^\s+/, ''))
      counter += 1
    }
    return lines
  }

  // The lines of one message, taken from the page's own block boundaries, skipping
  // chrome subtrees and preserving <pre> verbatim.
  const linesOf = (root, node, depth) => {
    const lines = []
    let current = ''
    const flush = () => {
      const line = current.replace(/\s+$/, '').replace(/^\s+/, '')
      if (line !== '') lines.push(line)
      current = ''
    }
    const walk = (el) => {
      if (!el || isChrome(el)) return
      const tag = String(el.tagName || '').toLowerCase()
      if (tag === 'br') { flush(); return }
      if (!el.children || el.children.length === 0) {
        const text = String(el.textContent || '')
        if (text !== '') {
          if (PRE_SPACE.test(styleOf(el, 'whiteSpace'))) {
            String(text).split(/\r\n|\r|\n/).forEach((part, index) => {
              if (index > 0) flush()
              current += part
            })
          } else {
            const collapsed = text.replace(/\s+/g, ' ')
            if (collapsed !== '') current += collapsed
          }
        }
        return
      }
      if (tag === 'ol' || tag === 'ul') {
        flush()
        for (const line of listLines(el, depth)) lines.push(line)
        return
      }
      const display = styleOf(el, 'display')
      if (display === 'none' || styleOf(el, 'visibility') === 'hidden') return
      const isBlock = BLOCK.test(display)
      if (isBlock) flush()
      for (const child of Array.from(el.childNodes || [])) {
        if (child.nodeType === 3) {
          const text = String(child.nodeValue || '')
          if (PRE_SPACE.test(styleOf(el, 'whiteSpace'))) {
            text.split(/\r\n|\r|\n/).forEach((part, index) => {
              if (index > 0) flush()
              current += part
            })
          } else {
            const collapsed = text.replace(/\s+/g, ' ')
            if (collapsed !== '') current += collapsed
          }
          continue
        }
        if (child.nodeType === 1) walk(child)
      }
      if (isBlock) flush()
    }
    walk(node)
    flush()
    void root
    return lines
  }

  const textOf = (el, depth) => {
    if (!el) return ''
    // A page that can render it gives the best line breaks; a virtualised node that
    // renders nothing falls back to its own boundaries.
    const rendered = String(el.innerText || '').trim()
    if (rendered !== '') return linesOf(el, el, depth || 0).join('\n').trim()
    return linesOf(el, el, depth || 0).join('\n').trim()
  }

  const containers = Array.from(document.querySelectorAll('.ds-message'))
  const turns = []
  const answers = []
  const answerTurns = []
  let lastWasAnswer = false
  const seen = []

  for (const node of containers) {
    if (seen.some((outer) => outer !== node && outer.contains(node))) continue
    seen.push(node)
    const body = node.querySelector('.ds-markdown')
    if (body) {
      // Two answers in a row means the later one lost its user node: dropped, never
      // attributed to whatever turn happens to be current.
      if (turns.length === 0 || lastWasAnswer) {
        lastWasAnswer = true
        continue
      }
      answers.push(textOf(body, 0))
      answerTurns.push(turns.length - 1)
      lastWasAnswer = true
      continue
    }
    turns.push(textOf(node, 0))
    lastWasAnswer = false
  }

  const composer = document.querySelector('textarea[placeholder^="给 DeepSeek 发送消息"]') || document.querySelector('textarea')
  return JSON.stringify({
    turns: turns,
    answers: answers,
    answerTurns: answerTurns,
    composerText: composer ? String(composer.value || '') : null,
    streaming: null,
    complete: null,
    pendingTurn: null
  })
})()
