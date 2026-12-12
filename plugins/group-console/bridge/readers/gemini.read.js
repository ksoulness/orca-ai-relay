// One page read for the Gemini tab, for the group console's own use.
//
// Measured defect this file fixes (gt-38): the saved answer read
//   "<day> • <place> / <tab> <tab> <tab> / <temp> °C | °F / <condition> / <high> <low> <rain> …/ <hour> <rain>% <temp>° …"
// because that turn embeds an interactive weather card (buttons for 温度/降水概率/风速,
// °C/°F toggles, an hourly strip) whose innerText is widget chrome, and because the
// prose carries an inline citation chip ("Google"). Both are UI chrome, skipped here
// at the DOM level - never by matching words - and an elided card leaves one explicit
// bracketed marker so nothing is silently missing from the answer.
//
// Kept from the tracked trial's proven adapter: the same pairing rule (an answer
// belongs to the user query rendered before it, in document order), the same
// completion facts (a visible, enabled stop control means generating; the newest
// query must own an answer before completion is claimed), the list-marker rule, and
// the <pre> white-space rule. The plugin's contract is returned:
// { turns, answers, answerTurns, composerText, streaming, complete, pendingTurn }.
(() => {
  const PRE_SPACE = /^(pre|pre-wrap|pre-line|break-spaces)$/
  const BLOCK = /^(block|flow-root|list-item|table|table-row|table-row-group|table-caption|flex|grid|contents)$/
  const DECIMAL = /^(decimal|decimal-leading-zero)$/
  // Custom elements that are page UI, not the model's words.
  const CHROME_TAGS = ['sources-carousel-inline', 'source-footnote', 'source-inline-chip', 'message-actions', 'copy-button', 'model-thoughts', 'mat-icon', 'button', 'svg', 'style', 'script']
  const WIDGET_TAGS = ['weather-card', 'response-element']

  const styleOf = (el, property) => {
    try {
      const style = getComputedStyle(el)
      return style ? String(style[property] || '').toLowerCase() : ''
    } catch (e) {
      return ''
    }
  }
  const attrOf = (el, name) => {
    try { return el && el.getAttribute ? el.getAttribute(name) : null } catch (e) { return null }
  }
  const intOf = (value) => {
    const parsed = parseInt(String(value === null || value === undefined ? '' : value), 10)
    return isNaN(parsed) ? null : parsed
  }
  const classNameOf = (el) => {
    try {
      const cls = el.className
      return String(cls && cls.baseVal !== undefined ? cls.baseVal : cls || '')
    } catch (e) {
      return ''
    }
  }

  // Is this element chrome (never printed), a widget (elided with one marker), or
  // ordinary content?
  const kindOf = (el) => {
    const tag = String(el.tagName || '').toLowerCase()
    if (CHROME_TAGS.indexOf(tag) >= 0) return 'chrome'
    const cls = classNameOf(el).toLowerCase()
    if (/sources-carousel|source-footnote|source-inline-chip|inline-chip|message-actions|copy-button/.test(cls)) return 'chrome'
    if (tag === 'weather-card') return 'widget'
    if (tag === 'response-element' && el.querySelector && el.querySelector('weather-card')) return 'widget'
    if (/attachment-container/.test(cls) && el.querySelector && el.querySelector('weather-card, response-element')) return 'widget'
    return 'content'
  }

  // A weather card is an interactive widget: its tab buttons, unit toggles, footer
  // link and per-hour strip are chrome, but the few facts it states are real data
  // that appears nowhere else in the answer. Measured stable hooks are used
  // (`.currently-header`, `.current-temp`, `.condition-text`, `.summary-item`,
  // `.forecast-item`); nothing is read by guessing at wording.
  const weatherLines = (el) => {
    const section = (el.querySelector && el.querySelector('section.weather-card')) || el
    const lines = []
    const flat = (text) => String(text || '').replace(/\s+/g, ' ').replace(/\s*•\s*/g, ' · ').trim()
    const header = section.querySelector && section.querySelector('.currently-header')
    if (header) {
      const text = flat(header.innerText)
      if (text !== '') lines.push(text)
    }
    const parts = []
    const temp = section.querySelector && section.querySelector('.current-temp')
    if (temp) {
      const value = String(temp.innerText || '').trim()
      const unit = section.querySelector && section.querySelector('.unit-button.active')
      if (value !== '') parts.push(value + (unit ? ' ' + String(unit.innerText || '').trim() : ''))
    }
    const condition = section.querySelector && section.querySelector('.condition-text')
    if (condition) {
      const text = String(condition.innerText || '').trim()
      if (text !== '') parts.push(text)
    }
    // One value per summary item; the containing block is only a fallback for a
    // build that stops rendering the items separately.
    const items = section.querySelectorAll ? Array.from(section.querySelectorAll('.temperature-summary .summary-item')) : []
    const summary = items.length > 0 ? items : (section.querySelectorAll ? Array.from(section.querySelectorAll('.temperature-summary')) : [])
    for (const item of summary) {
      const text = String(item.innerText || '').trim()
      if (text !== '') parts.push(text)
    }
    if (parts.length > 0) lines.push(parts.join(' · '))
    // The per-hour strip is duplicated noisy rows: one plain note stands in for it,
    // and the card itself stays untouched on the member's page.
    const hours = section.querySelectorAll ? section.querySelectorAll('.forecast-item').length : 0
    if (hours > 0) {
      lines.push('（页面上的天气卡片还有 ' + hours + ' 条逐小时预报，本面板不展开，详情请在该成员页面查看）')
    }
    return lines
  }

  const listLines = (listEl, depth) => {
    const lines = []
    const ordered = /^ol$/i.test(String(listEl.tagName || ''))
    const style = styleOf(listEl, 'listStyleType')
    const numbered = ordered && (style === '' || style === 'none' || DECIMAL.test(style))
    let counter = intOf(attrOf(listEl, 'start'))
    if (counter === null || counter < 0) counter = 1
    const pad = '  '.repeat(depth)
    for (const child of Array.from(listEl.children || [])) {
      if (!/^li$/i.test(String(child.tagName || ''))) continue
      const explicit = intOf(attrOf(child, 'value'))
      if (explicit !== null && explicit > 0) counter = explicit
      const inner = linesOf(child, child, depth + 1).filter((line) => line !== '')
      const marker = numbered ? counter + '. ' : '• '
      if (inner.length === 0) { counter += 1; continue }
      lines.push(pad + marker + inner[0].replace(/^\s+/, ''))
      for (const extra of inner.slice(1)) lines.push(pad + '  ' + extra.replace(/^\s+/, ''))
      counter += 1
    }
    return lines
  }

  const linesOf = (root, node, depth) => {
    const lines = []
    let current = ''
    const flush = () => {
      const line = current.replace(/\s+$/, '').replace(/^\s+/, '')
      if (line !== '') lines.push(line)
      current = ''
    }
    const walk = (el) => {
      if (!el || el.nodeType !== 1) return
      const kind = kindOf(el)
      if (kind === 'chrome') return
      if (kind === 'widget') {
        flush()
        // The card's own facts are kept as plain lines; only its controls, its hourly
        // strip and its footer link are dropped, and one plain Chinese note says so.
        for (const line of weatherLines(el)) lines.push(line)
        return
      }
      const tag = String(el.tagName || '').toLowerCase()
      if (tag === 'br') { flush(); return }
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

  const speakerStripped = (text) => {
    let value = String(text == null ? '' : text).trim()
    value = value.replace(/^(你说|你说：|你问|You said|You)\s*[:：]?\s*/i, '').trim()
    const parts = value.split(/\n{2,}/).map((part) => part.trim()).filter((part) => part !== '')
    if (parts.length > 1 && parts.every((part) => part === parts[0])) return parts[0]
    return value
  }

  const isVisible = (el) => {
    try {
      if (!el || el.hidden === true) return false
      const rects = typeof el.getClientRects === 'function' ? el.getClientRects() : null
      if (rects && rects.length === 0 && el.offsetParent === null) return false
      return true
    } catch (e) { return true }
  }
  const isEnabled = (el) => {
    try {
      if (!el) return false
      if (el.disabled === true) return false
      if (String(attrOf(el, 'aria-disabled')) === 'true') return false
      return true
    } catch (e) { return true }
  }
  const STOP_WORDS = /停止|停止回答|停止生成|中止生成|取消生成|\bstop\b|\bstop\s+(?:answering|generating|responding)\b/i
  const generatingNow = () => {
    let nodes = []
    try { nodes = Array.from(document.querySelectorAll('button, [role="button"]')) } catch (e) { nodes = [] }
    for (const node of nodes) {
      if (!isVisible(node) || !isEnabled(node)) continue
      const label = String(attrOf(node, 'aria-label') || '')
      const text = String(node.innerText || '').trim()
      const candidate = label !== '' ? label : text
      if (candidate === '' || candidate.length > 60) continue
      if (STOP_WORDS.test(candidate)) return true
    }
    return false
  }

  const turnText = (el) => {
    const queries = Array.from(el.querySelectorAll('.query-text'))
    const node = queries.length > 0 ? queries[queries.length - 1] : el
    // The rendered text keeps the blank line this page puts between the speaker
    // wrapper and the body; when that is unavailable the block lines are the
    // fallback. Either way `speakerStripped` removes the wrapper and a body the
    // page repeats twice (measured), so the plugin's equality match still holds.
    let raw = ''
    try { raw = String(node.innerText || '').trim() } catch (e) { raw = '' }
    if (raw === '') raw = linesOf(el, node, 0).join('\n')
    let value = speakerStripped(raw)
    const lines = value.split('\n').map((line) => line.trim()).filter((line) => line !== '')
    if (lines.length > 1 && lines.every((line) => line === lines[0])) value = lines[0]
    return value
  }

  const answerText = (el) => {
    // The reasoning block is subtracted by containment, never by wording.
    const reasoning = Array.from(el.querySelectorAll('model-thoughts, .thoughts'))
    const contents = Array.from(el.querySelectorAll('message-content')).filter(
      (node) => !reasoning.some((block) => block === node || block.contains(node))
    )
    const roots = contents.length > 0 ? contents : [el]
    const lines = []
    for (const root of roots) {
      for (const line of linesOf(root, root, 0)) {
        if (line.trim() !== '') lines.push(line.trim())
      }
    }
    return lines.join('\n')
  }

  const nodes = Array.from(document.querySelectorAll('user-query, model-response'))
  const turns = []
  const answers = []
  const answerTurns = []
  let current = -1
  for (const node of nodes) {
    const tag = String(node.tagName || '').toLowerCase()
    if (tag === 'user-query') {
      turns.push(turnText(node))
      current = turns.length - 1
      continue
    }
    answers.push({ text: answerText(node) })
    answerTurns.push(current)
  }

  const streaming = generatingNow()
  let pendingTurn = null
  if (turns.length > 0) {
    const paired = answerTurns.filter((turn) => typeof turn === 'number' && turn >= 0)
    if (answers.length === 0) pendingTurn = true
    else pendingTurn = (paired.length > 0 ? Math.max.apply(null, paired) : -1) < turns.length - 1
  }
  let complete = null
  if (streaming) complete = false
  else if (pendingTurn === true) complete = null
  else if (answers.length > 0) complete = true

  const editor =
    document.querySelector('rich-textarea .ql-editor[role="textbox"]') ||
    document.querySelector('[data-test-id="prompt-input"][role="textbox"]') ||
    document.querySelector('[role="textbox"][aria-label*="Gemini"]')

  return JSON.stringify({
    turns: turns,
    answers: answers,
    answerTurns: answerTurns,
    composerText: editor ? String(editor.innerText || editor.value || '') : null,
    streaming: streaming,
    complete: complete,
    pendingTurn: pendingTurn
  })
})()
