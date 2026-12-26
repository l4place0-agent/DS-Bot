// Outbound text for IM platforms. Bots write Markdown; each platform adapter turns it
// into what the platform renders (Telegram HTML) or plain text, and cuts it at the
// platform's per-message limit without breaking inside a code fence when it can help it.

const escapeHtml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// Inline Markdown inside one line or block: `code`, **bold**, _italic_, ~~strike~~,
// [label](url). Code spans are pulled out first so markers inside them stay literal.
function inlineHtml(line) {
  const spans = []
  const kept = line.replace(/`([^`]+)`/g, (_all, code) => {
    spans.push(`<code>${escapeHtml(code)}</code>`)
    return `\x00${spans.length - 1}\x00`
  })
  const html = escapeHtml(kept)
    .replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (_all, label, url) => `<a href="${escapeHtml(url)}">${label}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/__([^_]+)__/g, '<b>$1</b>')
    .replace(/\*([^*]+)\*/g, '<i>$1</i>')
    .replace(/\b_([^_]+)_\b/g, '<i>$1</i>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>')
  return html.replace(/\u0000(\d+)\u0000/g, (_all, index) => spans[Number(index)])
}

function inlinePlain(line) {
  return line
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (_all, label, url) => (label === url ? label : `${label} (${url})`))
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\b_([^_]+)_\b/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
}

// One Markdown document as blocks: fenced code stays a block of its own so chunking
// can keep it whole; the rest splits on blank lines.
function blocks(markdown) {
  const out = []
  const lines = String(markdown).split('\n')
  let at = 0
  let buffer = []
  const flush = () => {
    if (buffer.length > 0) out.push({ kind: 'text', lines: buffer })
    buffer = []
  }
  while (at < lines.length) {
    const line = lines[at]
    const fence = /^```(\S*)\s*$/.exec(line)
    if (fence !== null) {
      flush()
      const close = lines.slice(at + 1).findIndex(item => /^```\s*$/.test(item))
      const body = close === -1 ? lines.slice(at + 1) : lines.slice(at + 1, at + 1 + close)
      out.push({ kind: 'code', lang: fence[1] ?? '', lines: body, open: true })
      at += 1 + (close === -1 ? body.length : close + 1)
      continue
    }
    if (line.trim() === '') flush()
    else buffer.push(line)
    at += 1
  }
  flush()
  return out
}

const renderHtml = block => (block.kind === 'code'
  ? `<pre><code${block.lang ? ` class="language-${escapeHtml(block.lang)}"` : ''}>${escapeHtml(block.lines.join('\n'))}</code></pre>`
  : block.lines.map(inlineHtml).join('\n'))

const renderPlain = block => (block.kind === 'code' ? block.lines.join('\n') : block.lines.map(inlinePlain).join('\n'))

export function toTelegramHtml(markdown) {
  return blocks(markdown).map(renderHtml).join('\n')
}

export function toPlain(markdown) {
  return blocks(markdown).map(renderPlain).join('\n')
}

// Count serialized UTF-16 units, but consume whole Unicode characters. Encode
// after choosing a character so an HTML entity can never straddle two sends.
function escapedChunks(value, limit, open = '', close = '') {
  const room = limit - open.length - close.length
  const chunks = []
  let html = ''
  let text = ''
  for (const char of value) {
    const encoded = escapeHtml(char)
    if (encoded.length > room) throw new RangeError('Limit cannot fit one encoded character')
    if (html.length + encoded.length > room) {
      chunks.push({ html: open + html + close, text })
      html = ''
      text = ''
    }
    html += encoded
    text += char
  }
  if (text) chunks.push({ html: open + html + close, text })
  return chunks
}

function forceCut(block, limit) {
  if (block.kind === 'code') {
    const body = block.lines.join('\n')
    const close = '</code></pre>'
    let open = `<pre><code${block.lang ? ` class="language-${escapeHtml(block.lang)}"` : ''}>`
    // Keep room for the longest escape, even with an oversized language label.
    if (open.length + close.length + 5 > limit) open = '<pre><code>'
    if (open.length + close.length + 5 > limit) return escapedChunks(body, limit)
    return escapedChunks(body, limit, open, close)
  }
  const chunks = []
  let html = ''
  let text = ''
  const flush = () => {
    if (html) chunks.push({ html, text })
    html = ''
    text = ''
  }
  for (const line of block.lines) {
    const formatted = inlineHtml(line)
    const plain = inlinePlain(line)
    if (html && html.length + 1 + formatted.length > limit) flush()
    if (formatted.length > limit) {
      // Degrade only the oversized line. Cutting rendered HTML breaks tags
      // and makes the corresponding plain-text fallback diverge.
      chunks.push(...escapedChunks(plain, limit))
    } else {
      html = html ? html + '\n' + formatted : formatted
      text = text ? text + '\n' + plain : plain
    }
  }
  flush()
  return chunks
}

// Prefer a nearby line/word boundary. Keep the separator so joining the
// chunks recovers the original text including code indentation.
export function chunkMarkdown(markdown, limit) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Invalid message limit')
  const chunks = []
  let rest = String(markdown ?? '')
  while (rest.length > limit) {
    let at = limit
    const newline = rest.lastIndexOf('\n', limit - 1)
    if (newline > limit / 2) at = newline + 1
    else {
      const space = rest.lastIndexOf(' ', limit - 1)
      if (space > limit / 2) at = space + 1
    }
    if (rest.charCodeAt(at - 1) >= 0xd800 && rest.charCodeAt(at - 1) <= 0xdbff) at--
    if (at === 0) throw new RangeError('Limit cannot fit one character')
    chunks.push(rest.slice(0, at))
    rest = rest.slice(at)
  }
  if (rest) chunks.push(rest)
  return chunks
}

export function chunkTelegram(markdown, limit = 4096) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Invalid message limit')
  const chunks = []
  let html = ''
  let text = ''
  const flush = () => {
    if (html === '' && text === '') return
    chunks.push({ html, text })
    html = ''
    text = ''
  }
  for (const block of blocks(markdown)) {
    const blockHtml = renderHtml(block)
    const blockText = renderPlain(block)
    const candidate = html === '' ? blockHtml : `${html}\n${blockHtml}`
    if (candidate.length <= limit) {
      html = candidate
      text = text === '' ? blockText : `${text}\n${blockText}`
      continue
    }
    flush()
    if (blockHtml.length <= limit) {
      html = blockHtml
      text = blockText
      continue
    }
    chunks.push(...forceCut(block, limit))
  }
  flush()
  return chunks
}
