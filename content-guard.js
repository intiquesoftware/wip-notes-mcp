// Guards create_note/update_note's plain-text-only content field against
// markdown and HTML, which silently render as literal source text instead of
// formatted rich text (see RICH-TEXT-FORMAT-ISSUE.md). Rich formatting must
// go through import_from_file / update_from_file instead.

const HTML_TAG_RE = /<[a-z][a-z0-9]*[\s/>]/i
const MD_HEADING_RE = /^\s*#{1,6}\s/m
const MD_CHECKLIST_RE = /^\s*[-*]\s+\[[ x]\]/mi

export function looksLikeMarkup(content) {
  if (!content) return false
  return HTML_TAG_RE.test(content) || MD_HEADING_RE.test(content) || MD_CHECKLIST_RE.test(content)
}

export function assertPlainText(content) {
  if (looksLikeMarkup(content)) {
    throw new Error(
      'content must be plain text (paragraphs separated by newlines). ' +
      'Detected HTML or markdown. For headings, checklists, tables, bold, or links, ' +
      'write an HTML file and use import_from_file (new note) or update_from_file (existing note) instead.'
    )
  }
}
