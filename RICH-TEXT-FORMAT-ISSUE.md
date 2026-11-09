# Issue: Agents write broken notes because the rich-text path is undiscoverable

**Found:** 2026-07-28, during a live session creating a client meeting checklist.
**Symptom:** Claude produced a note containing raw markdown, then — after being corrected — a note containing a raw HTML document. Both displayed as literal source text in the app. It took three attempts and reading the MCP source to get correct rich text.

---

## What actually happened

1. Asked for a checklist note. Claude called `create_note` with markdown (`#`, `**bold**`, `- [ ]`).
   → Rendered as literal markdown characters.
2. Corrected to "it should be rich text." Claude inspected an existing note (`Social Scripts 1`), found a full HTML document stored in its `content`, concluded HTML was the format, and called `update_note` with HTML.
   → Rendered as literal HTML source.
3. Only after reading `index.js` and `html-to-tiptap.js` directly did the correct path become clear: **`import_from_file`**.

Total cost: three round trips and two deleted notes for what should have been one call.

---

## Root cause — four compounding problems

### 1. The tool description is silent about format

```js
{
  name: 'create_note',
  description: 'Create a new note in a notebook, optionally inside a note group.',
  ...
  content: { type: 'string', description: 'Plain text content. Paragraphs separated by newlines.' }
}
```

The **tool** description says nothing about format. The constraint lives only in a **property** description, which is the easiest thing in a schema to skim past. Anything that reads like a general-purpose "create a note" tool will get called with whatever markup the model habitually writes.

### 2. Nothing connects `create_note` to `import_from_file`

An agent reaching for "make me a note" has no reason to read the `import_from_file` schema. There is no cross-reference in either direction. The rich-text capability is effectively invisible unless you happen to enumerate every tool first.

### 3. The stored data actively teaches the wrong answer

Existing notes already contain raw HTML documents from earlier sessions that made this same mistake. So the natural debugging move — "let me look at how existing notes are stored" — **confirms the wrong format**. The corpus is poisoned with prior failures, and each new failure adds to it.

`Social Scripts 1` (id `97378031-ba7a-4240-8e22-5f21cc01b39b`, created 2026-07-02) is one of these. It should be re-imported.

### 4. `get_note` cannot detect the failure

`get_note` returns `contentToText(note.content)` — a flattened plain-text rendering. A note stored as correct TipTap JSON and a note stored as a literal HTML string both come back as readable text. **There is no way to verify success through the API.** The only way to know the note is broken is for a human to look at the app.

This is the worst of the four: it removes the feedback loop entirely. An agent can write a broken note, verify it, and confidently report success.

---

## Fixes, in priority order

### P0 — Make `create_note`/`update_note` reject markup

Cheapest fix with the highest payoff. Detect obvious markup and fail loudly with a pointer:

```js
function assertPlainText(content) {
  if (/<[a-z][a-z0-9]*[\s/>]/i.test(content) || /^\s*#{1,6}\s/m.test(content) || /^\s*[-*]\s+\[[ x]\]/m.test(content)) {
    throw new Error(
      'content must be plain text (paragraphs separated by newlines). ' +
      'Detected HTML or markdown. For headings, checklists, tables, bold, or links, ' +
      'write an HTML file and use import_from_file instead.'
    )
  }
}
```

An error at call time is worth more than any amount of documentation — it arrives exactly when the mistake is made.

### P0 — Rewrite the tool descriptions

```js
create_note:  'Create a note from PLAIN TEXT (paragraphs separated by newlines).
               Does NOT accept markdown or HTML. For headings, checklists, tables,
               bold, or links, use import_from_file instead.'

update_note:  'Update a note. The content field is PLAIN TEXT only and replaces
               existing content — it will flatten any rich formatting the note
               already has. Same restriction as create_note.'

import_from_file: 'Create a note with RICH formatting — headings, checklists,
               tables, bold, italic, links. This is the only way to produce
               formatted notes. Write an HTML file, then import it.'
```

### P1 — Add `update_from_file`

**There is currently no way to update an existing note with rich content.** `update_note` only takes plain text. Fixing a formatted note means delete + re-import, which loses the note id, sort order, and creation date.

This is a real functional gap, not just a docs problem.

### P1 — Let `get_note` return raw content

Add a `raw: true` option that returns the stored JSON instead of `contentToText()`. Without it, agents cannot self-verify and cannot detect the poisoned notes already in the database.

### P2 — Document the supported HTML subset

`htmlToTiptap` silently discards a lot, and none of it is documented:

- **Stripped entirely before parsing:** `<style>`, `<script>`, `<nav>`, `<header>`, `<footer>`, `<aside>`
  → CSS is a no-op, and **content inside `<header>` is silently deleted**. This bit me: my first HTML attempt put the document title block in a `<header>` and it would have vanished without a trace.
- **Supported blocks:** `h1`–`h6`, `p`, `ul`, `ol`, `blockquote`, `table` (+`thead`/`tbody`/`tfoot`), `hr`, `img`. `div`/`section`/`article`/`main`/`figure`/`details` pass through.
- **Supported marks:** `strong`/`b`, `em`/`i`, `u`, `code`/`kbd`, `s`/`del`/`strike`, `a`
- **Task lists:** `<ul data-type="taskList"><li data-checked="false"><div>text</div></li></ul>`
  This is the only way to get native checkboxes and it is completely undiscoverable from the tool schemas.
- **HTML entities are not decoded** — `&amp;` renders as literal `&amp;`. Use literal characters.
- Anything unrecognized falls through to `convertParagraphLike`, so unsupported markup degrades to a paragraph rather than erroring.

### P2 — Clean up existing poisoned notes

Scan for notes whose content parses as a string starting with `<!DOCTYPE` or `<html`, or whose text contains obvious markdown headers. Re-import or flag them. At minimum, `Social Scripts 1`.

---

## Suggested prompt for the fix session

> In `/Volumes/Projects/07-Sally-Forth-Ventures/02-Intique-Software/wip-notes-mcp/`, read `RICH-TEXT-FORMAT-ISSUE.md`. Implement P0 and P1: add markup detection that throws on HTML/markdown in `create_note`/`update_note`, rewrite the three tool descriptions, add an `update_from_file` tool mirroring `import_from_file` but updating an existing note id, and add a `raw` option to `get_note`. Add tests alongside the existing ones in `test/`.
