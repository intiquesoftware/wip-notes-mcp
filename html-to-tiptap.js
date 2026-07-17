import { parse as parseHtml } from 'node-html-parser'

// ── HTML → TipTap ProseMirror JSON ───────────────────────────────────────────

function htmlToTiptap(rawHtml, imageMap = null) {
  const cleaned = rawHtml
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, '')
    .replace(/<header\b[^>]*>[\s\S]*?<\/header>/gi, '')
    .replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, '')
    .replace(/<aside\b[^>]*>[\s\S]*?<\/aside>/gi, '')
  const root = parseHtml(cleaned)
  const body = root.querySelector('body') || root
  const content = convertBlockChildren(body.childNodes, imageMap)
  return { type: 'doc', content: content.length ? content : [{ type: 'paragraph', content: [] }] }
}

function convertBlockChildren(nodes, imageMap) {
  const result = []
  for (const node of nodes) {
    const converted = convertBlockNode(node, imageMap)
    if (converted === null) continue
    if (Array.isArray(converted)) result.push(...converted)
    else result.push(converted)
  }
  return result
}

const BLOCK_PASSTHROUGH = new Set(['article', 'section', 'main', 'div', 'figure', 'details'])

function convertBlockNode(node, imageMap) {
  if (node.nodeType === 3) return null // bare text at block level — skip
  const tag = (node.rawTagName || '').toLowerCase()
  if (!tag) return null

  if (tag === 'img') {
    const src = node.getAttribute('src')
    if (!src) return null
    const resolvedSrc = imageMap?.get(src) ?? src
    const alt = node.getAttribute('alt') || ''
    return { type: 'image', attrs: { src: resolvedSrc, alt } }
  }
  if (['h1','h2','h3','h4','h5','h6'].includes(tag)) {
    const inlines = convertInlineChildren(node.childNodes)
    return inlines.length ? { type: 'heading', attrs: { level: parseInt(tag[1]) }, content: inlines } : null
  }
  if (tag === 'p') {
    return convertParagraphLike(node, imageMap)
  }
  if (tag === 'ul' && node.getAttribute('data-type') === 'taskList') {
    const items = node.childNodes
      .filter((n) => (n.rawTagName || '').toLowerCase() === 'li')
      .map((li) => {
        const checked = li.getAttribute('data-checked') === 'true'
        const div = li.querySelector('div') || li
        const inlines = convertInlineChildren(div.childNodes)
        return { type: 'taskItem', attrs: { checked }, content: [{ type: 'paragraph', content: inlines }] }
      })
    return items.length ? { type: 'taskList', content: items } : null
  }
  if (tag === 'ul') {
    const items = convertListItems(node.childNodes)
    return items.length ? { type: 'bulletList', content: items } : null
  }
  if (tag === 'ol') {
    const items = convertListItems(node.childNodes)
    return items.length ? { type: 'orderedList', content: items } : null
  }
  if (tag === 'blockquote') {
    const inner = convertBlockChildren(node.childNodes, imageMap)
    return inner.length ? { type: 'blockquote', content: inner } : null
  }
  if (tag === 'table') return convertTable(node)
  if (tag === 'hr') return { type: 'horizontalRule' }
  if (tag === 'br') return null

  // Passthrough containers — recurse
  if (BLOCK_PASSTHROUGH.has(tag)) return convertBlockChildren(node.childNodes, imageMap)

  // Anything else — treat as paragraph
  return convertParagraphLike(node, imageMap)
}

// True if this node is (or contains, at any depth) an <img>. Real-world HTML
// very commonly wraps images in a sizing/positioning element — Google Docs
// exports every image as <span style="width:...;height:...;"><img></span>,
// WordPress and others nest similarly — so this can't stop at direct children.
function nodeContainsImg(node) {
  if (!node) return false
  if ((node.rawTagName || '').toLowerCase() === 'img') return true
  return (node.childNodes || []).some(nodeContainsImg)
}

// <img> is a block-level node in this doc schema, but real-world HTML very
// commonly nests it inside a <p> (WordPress, doc exports, etc.), sometimes
// wrapped in an intermediate <span>/<div>. convertInlineChildren has no case
// for it, so it must be pulled out here — otherwise it's silently dropped
// and replaced by an empty paragraph.
function convertParagraphLike(node, imageMap) {
  const children = node.childNodes
  const hasImg = children.some(nodeContainsImg)
  if (!hasImg) {
    const inlines = convertInlineChildren(children)
    return { type: 'paragraph', content: inlines.length ? inlines : [] }
  }

  const blocks = []
  let run = []
  const flushRun = () => {
    const inlines = convertInlineChildren(run)
    if (inlines.length) blocks.push({ type: 'paragraph', content: inlines })
    run = []
  }
  const pushImage = (imgNode) => {
    flushRun()
    const src = imgNode.getAttribute('src')
    if (src) {
      const resolvedSrc = imageMap?.get(src) ?? src
      const alt = imgNode.getAttribute('alt') || ''
      blocks.push({ type: 'image', attrs: { src: resolvedSrc, alt } })
    }
  }
  // Walk children, descending into any wrapper element that contains an
  // <img> so it's found regardless of nesting depth; wrapper elements with
  // no image inside are left intact for convertInlineChildren to handle.
  const walk = (nodes) => {
    for (const child of nodes) {
      if ((child.rawTagName || '').toLowerCase() === 'img') {
        pushImage(child)
      } else if (nodeContainsImg(child)) {
        walk(child.childNodes || [])
      } else {
        run.push(child)
      }
    }
  }
  walk(children)
  flushRun()
  return blocks
}

const FETCH_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

async function buildImageMap(rawHtml, pageUrl, maxImages) {
  const srcs = []
  const seen = new Set()
  for (const m of rawHtml.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) {
    const src = m[1]
    if (!seen.has(src) && !src.startsWith('data:')) {
      seen.add(src)
      srcs.push(src)
    }
  }
  const map = new Map()
  for (const src of srcs.slice(0, maxImages)) {
    try {
      const absUrl = new URL(src, pageUrl).href
      const res = await fetch(absUrl, { headers: { 'User-Agent': FETCH_UA } })
      if (!res.ok) continue
      const buf = await res.arrayBuffer()
      const mime = res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/jpeg'
      map.set(src, `data:${mime};base64,${Buffer.from(buf).toString('base64')}`)
    } catch {
      // skip images that fail to fetch
    }
  }
  return map
}

function convertListItems(nodes) {
  return nodes
    .filter((n) => (n.rawTagName || '').toLowerCase() === 'li')
    .map((li) => {
      const inlines = convertInlineChildren(li.childNodes)
      return { type: 'listItem', content: [{ type: 'paragraph', content: inlines }] }
    })
}

function convertTable(tableNode) {
  const rows = []

  // Collect all <tr> elements regardless of whether they're in thead/tbody/tfoot
  for (const child of tableNode.childNodes) {
    const tag = (child.rawTagName || '').toLowerCase()
    if (tag === 'tr') {
      rows.push(child)
    } else if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot') {
      for (const row of child.childNodes) {
        if ((row.rawTagName || '').toLowerCase() === 'tr') rows.push(row)
      }
    }
  }

  if (!rows.length) return null

  const tableRows = rows.map((tr) => {
    const cells = []
    for (const cell of tr.childNodes) {
      const cellTag = (cell.rawTagName || '').toLowerCase()
      if (cellTag !== 'td' && cellTag !== 'th') continue

      const colspan = parseInt(cell.getAttribute('colspan') || '1', 10)
      const rowspan = parseInt(cell.getAttribute('rowspan') || '1', 10)
      const inlines = convertInlineChildren(cell.childNodes)
      const nodeType = cellTag === 'th' ? 'tableHeader' : 'tableCell'

      cells.push({
        type: nodeType,
        attrs: {
          colspan: colspan || 1,
          rowspan: rowspan || 1,
          colwidth: null,
        },
        content: [{ type: 'paragraph', content: inlines.length ? inlines : [] }],
      })
    }
    return cells.length ? { type: 'tableRow', content: cells } : null
  }).filter(Boolean)

  return tableRows.length ? { type: 'table', content: tableRows } : null
}

function convertInlineChildren(nodes, marks = []) {
  const result = []
  for (const node of nodes) {
    if (node.nodeType === 3) {
      const text = node.rawText.replace(/\n/g, ' ').replace(/\s+/g, ' ')
      if (text.trim()) {
        const n = { type: 'text', text }
        if (marks.length) n.marks = marks
        result.push(n)
      }
      continue
    }
    const tag = (node.rawTagName || '').toLowerCase()
    if (tag === 'br') { result.push({ type: 'hardBreak' }); continue }
    if (tag === 'strong' || tag === 'b') { result.push(...convertInlineChildren(node.childNodes, addMark(marks, { type: 'bold' }))); continue }
    if (tag === 'em' || tag === 'i')     { result.push(...convertInlineChildren(node.childNodes, addMark(marks, { type: 'italic' }))); continue }
    if (tag === 'u')                     { result.push(...convertInlineChildren(node.childNodes, addMark(marks, { type: 'underline' }))); continue }
    if (tag === 'code' || tag === 'kbd') { result.push(...convertInlineChildren(node.childNodes, addMark(marks, { type: 'code' }))); continue }
    if (tag === 's' || tag === 'del' || tag === 'strike') { result.push(...convertInlineChildren(node.childNodes, addMark(marks, { type: 'strike' }))); continue }
    if (tag === 'a') {
      const href = node.getAttribute('href')
      const linkMarks = href ? addMark(marks, { type: 'link', attrs: { href, target: null } }) : marks
      result.push(...convertInlineChildren(node.childNodes, linkMarks))
      continue
    }
    // Inline containers (span, etc.) — recurse
    result.push(...convertInlineChildren(node.childNodes, marks))
  }
  return result
}

function addMark(existing, mark) {
  return existing.some((m) => m.type === mark.type) ? existing : [...existing, mark]
}

export { htmlToTiptap, buildImageMap, FETCH_UA }
