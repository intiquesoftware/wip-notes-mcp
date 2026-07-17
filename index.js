#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import initSqlJs from 'sql.js'
import { readFileSync, writeFileSync, existsSync } from 'fs'
import { randomUUID } from 'crypto'
import { homedir } from 'os'
import { join } from 'path'
import { htmlToTiptap, buildImageMap, FETCH_UA } from './html-to-tiptap.js'

// ── Database path ─────────────────────────────────────────────────────────────

const DB_PATH =
  process.env.WIP_NOTES_DB ||
  join(homedir(), 'Library', 'Application Support', 'WIP Notes', 'wip-notes.db')

if (!existsSync(DB_PATH)) {
  process.stderr.write(`WIP Notes database not found at: ${DB_PATH}\n`)
  process.stderr.write(`Set WIP_NOTES_DB env var to override the path.\n`)
  process.exit(1)
}

const SQL = await initSqlJs()

// Reload from disk on every call so we always see current app data
function openDb() {
  return new SQL.Database(readFileSync(DB_PATH))
}

function saveDb(db) {
  writeFileSync(DB_PATH, Buffer.from(db.export()))
}

// ── sql.js helpers ────────────────────────────────────────────────────────────

function all(db, sql, params = []) {
  const stmt = db.prepare(sql)
  stmt.bind(params)
  const rows = []
  while (stmt.step()) rows.push(stmt.getAsObject())
  stmt.free()
  return rows
}

function get(db, sql, params = []) {
  return all(db, sql, params)[0] ?? null
}

// Read-only query — opens, reads, closes
function query(sql, params = []) {
  const db = openDb()
  const result = all(db, sql, params)
  db.close()
  return result
}

function queryOne(sql, params = []) {
  return query(sql, params)[0] ?? null
}

// Write query — opens, runs, saves, closes
function execute(sql, params = []) {
  const db = openDb()
  db.run(sql, params)
  saveDb(db)
  db.close()
}

// Multiple writes in one open/save cycle
function executeMany(fns) {
  const db = openDb()
  fns(db)
  saveDb(db)
  db.close()
}

// ── Content helpers ───────────────────────────────────────────────────────────

function extractText(node) {
  if (!node) return ''
  if (node.type === 'text') return node.text || ''
  if (node.type === 'hardBreak') return '\n'
  if (!node.content) return ''
  if (node.type === 'taskItem') {
    const checked = node.attrs?.checked ? 'x' : ' '
    const children = node.content.map(extractText).join('').trim()
    return `[${checked}] ${children}\n`
  }
  if (node.type === 'taskList') return node.content.map(extractText).join('')
  const children = node.content.map(extractText).join('')
  const blocks = ['paragraph', 'heading', 'codeBlock', 'blockquote', 'listItem']
  return blocks.includes(node.type) ? children + '\n' : children
}

function contentToText(contentJson) {
  try {
    const doc = typeof contentJson === 'string' ? JSON.parse(contentJson) : contentJson
    return extractText(doc).trim()
  } catch {
    return ''
  }
}

function textToContent(text) {
  return {
    type: 'doc',
    content: (text || '').split('\n').map((line) => ({
      type: 'paragraph',
      attrs: { indent: 0, textAlign: null },
      ...(line.trim() ? { content: [{ type: 'text', text: line }] } : {}),
    })),
  }
}

function today() {
  return new Date().toISOString().split('T')[0]
}

// ── Tools ─────────────────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'list_notebooks',
    description: 'List all notebooks in WIP Notes.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_notes',
    description: 'List notes. Optionally filter by notebook. Returns groupId and groupName for each note.',
    inputSchema: {
      type: 'object',
      properties: {
        notebook_id: { type: 'string', description: 'Notebook ID to filter by. Omit to list all notes.' },
      },
    },
  },
  {
    name: 'get_note',
    description: 'Get the full content of a note as plain text.',
    inputSchema: {
      type: 'object',
      required: ['note_id'],
      properties: {
        note_id: { type: 'string', description: 'Note ID.' },
      },
    },
  },
  {
    name: 'search_notes',
    description: 'Search for notes whose title or content contains the query string.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Search term.' },
      },
    },
  },
  {
    name: 'import_from_url',
    description: 'Fetch a web page URL and create a new note with its content, preserving headings, bold, italic, lists, links, and optionally images.',
    inputSchema: {
      type: 'object',
      required: ['notebook_id', 'url'],
      properties: {
        notebook_id:    { type: 'string',  description: 'Notebook ID to create the note in.' },
        url:            { type: 'string',  description: 'The web page URL to import.' },
        title:          { type: 'string',  description: 'Override the note title. Defaults to the page <title> tag.' },
        color:          { type: 'string',  description: 'Color label hex. Optional.' },
        group_id:       { type: 'string',  description: 'Note group ID. Optional.' },
        include_images: { type: 'boolean', description: 'Fetch and embed page images as base64 data URLs. Defaults to false.' },
        max_images:     { type: 'integer', description: 'Maximum number of images to embed. Defaults to 20.' },
      },
    },
  },
  {
    name: 'import_from_file',
    description: 'Read a local HTML file and create a new note with its content, preserving headings, bold, italic, lists, links, and tables. Use this instead of import_from_url when the file is on disk rather than hosted publicly.',
    inputSchema: {
      type: 'object',
      required: ['notebook_id', 'file_path'],
      properties: {
        notebook_id: { type: 'string', description: 'Notebook ID to create the note in.' },
        file_path:   { type: 'string', description: 'Absolute path to the local HTML file.' },
        title:       { type: 'string', description: 'Override the note title. Defaults to the <title> tag in the file.' },
        color:       { type: 'string', description: 'Color label hex. Optional.' },
        group_id:    { type: 'string', description: 'Note group ID. Optional.' },
      },
    },
  },
  {
    name: 'create_note',
    description: 'Create a new note in a notebook, optionally inside a note group.',
    inputSchema: {
      type: 'object',
      required: ['notebook_id', 'title'],
      properties: {
        notebook_id: { type: 'string', description: 'Notebook ID to create the note in.' },
        title:       { type: 'string', description: 'Note title.' },
        content:     { type: 'string', description: 'Plain text content. Paragraphs separated by newlines.' },
        color:       { type: 'string', description: 'Color label hex (e.g. #FF3B30 red, #FF9500 orange, #FFD60A yellow, #34C759 green, #007AFF blue, #AF52DE purple, #8E8E93 gray). Optional.' },
        group_id:    { type: 'string', description: 'Note group ID to place the note into. The group must belong to the same notebook. Optional.' },
      },
    },
  },
  {
    name: 'update_note',
    description: "Update a note's title, content, color label, and/or group assignment.",
    inputSchema: {
      type: 'object',
      required: ['note_id'],
      properties: {
        note_id:  { type: 'string', description: 'Note ID.' },
        title:    { type: 'string', description: 'New title.' },
        content:  { type: 'string', description: 'New plain text content. Replaces existing content.' },
        color:    { type: 'string', description: 'New color label hex. Pass empty string to remove the label.' },
        group_id: { type: 'string', description: 'Note group ID to assign. Pass empty string to remove from any group (ungroup).' },
      },
    },
  },
  {
    name: 'delete_note',
    description: 'Delete a note permanently.',
    inputSchema: {
      type: 'object',
      required: ['note_id'],
      properties: {
        note_id: { type: 'string', description: 'Note ID.' },
      },
    },
  },
  {
    name: 'create_notebook',
    description: 'Create a new notebook.',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name:  { type: 'string', description: 'Notebook name.' },
        color: { type: 'string', description: 'Label color hex (e.g. #ff3b30). Optional.' },
      },
    },
  },
  {
    name: 'update_notebook',
    description: "Update a notebook's name and/or color label.",
    inputSchema: {
      type: 'object',
      required: ['notebook_id'],
      properties: {
        notebook_id: { type: 'string', description: 'Notebook ID.' },
        name:  { type: 'string', description: 'New notebook name.' },
        color: { type: 'string', description: 'New color label hex. Pass empty string to remove the label.' },
      },
    },
  },
  {
    name: 'delete_notebook',
    description: 'Delete a notebook and all its notes permanently.',
    inputSchema: {
      type: 'object',
      required: ['notebook_id'],
      properties: {
        notebook_id: { type: 'string', description: 'Notebook ID.' },
      },
    },
  },
  {
    name: 'list_note_groups',
    description: 'List note groups within a notebook, or all note groups across all notebooks.',
    inputSchema: {
      type: 'object',
      properties: {
        notebook_id: { type: 'string', description: 'Notebook ID to filter by. Omit to list all groups.' },
      },
    },
  },
  {
    name: 'create_note_group',
    description: 'Create a new note group within a notebook.',
    inputSchema: {
      type: 'object',
      required: ['notebook_id', 'name'],
      properties: {
        notebook_id: { type: 'string', description: 'Notebook ID to create the group in.' },
        name:        { type: 'string', description: 'Group name.' },
        color:       { type: 'string', description: 'Color label hex (e.g. #FF3B30). Optional.' },
      },
    },
  },
  {
    name: 'update_note_group',
    description: "Update a note group's name, color, or collapsed state.",
    inputSchema: {
      type: 'object',
      required: ['group_id'],
      properties: {
        group_id:     { type: 'string', description: 'Note group ID.' },
        name:         { type: 'string', description: 'New group name.' },
        color:        { type: 'string', description: 'New color label hex. Pass empty string to remove.' },
        is_collapsed: { type: 'boolean', description: 'Whether the group is collapsed in the sidebar.' },
      },
    },
  },
  {
    name: 'delete_note_group',
    description: 'Delete a note group. Notes in the group remain in the notebook but become ungrouped.',
    inputSchema: {
      type: 'object',
      required: ['group_id'],
      properties: {
        group_id: { type: 'string', description: 'Note group ID.' },
      },
    },
  },
  {
    name: 'move_note',
    description: 'Move a single note to a different notebook, and optionally into a note group.',
    inputSchema: {
      type: 'object',
      required: ['note_id', 'notebook_id'],
      properties: {
        note_id:     { type: 'string', description: 'Note ID to move.' },
        notebook_id: { type: 'string', description: 'Destination notebook ID.' },
        group_id:    { type: 'string', description: 'Destination note group ID. Must belong to the destination notebook. Pass empty string to place note outside any group. Optional.' },
      },
    },
  },
  {
    name: 'move_notes',
    description: 'Move multiple notes to a destination notebook, and optionally into a note group. Filter by note IDs, title substring, color label, or any combination. At least one of note_ids, title_contains, or color is required.',
    inputSchema: {
      type: 'object',
      required: ['notebook_id'],
      properties: {
        notebook_id:        { type: 'string', description: 'Destination notebook ID.' },
        group_id:           { type: 'string', description: 'Destination note group ID. Must belong to the destination notebook. Pass empty string to place notes outside any group. Optional.' },
        note_ids:           { type: 'array', items: { type: 'string' }, description: 'Explicit list of note IDs to move.' },
        title_contains:     { type: 'string', description: 'Move notes whose title contains this string (case-insensitive).' },
        color:              { type: 'string', description: 'Move notes with this color label hex (e.g. #FF3B30).' },
        source_notebook_id: { type: 'string', description: 'Limit scope to notes in this notebook. Optional — omit to search all notebooks.' },
      },
    },
  },
]

// ── Tool handler ──────────────────────────────────────────────────────────────

async function handleTool(name, args) {
  switch (name) {

    case 'list_notebooks': {
      return query(`
        SELECT f.id, f.name, f.color,
               f.created_at as createdAt, f.updated_at as updatedAt,
               COUNT(n.id) as noteCount
        FROM folders f
        LEFT JOIN notes n ON n.folder_id = f.id
        GROUP BY f.id
        ORDER BY f.sort_order ASC
      `).map((r) => ({ ...r, color: r.color || null }))
    }

    case 'list_notes': {
      const folderMap = {}
      query('SELECT id, name FROM folders').forEach((f) => { folderMap[f.id] = f.name })
      const groupMap = {}
      query('SELECT id, name FROM note_groups').forEach((g) => { groupMap[g.id] = g.name })
      const notes = args.notebook_id
        ? query('SELECT id, folder_id as notebookId, group_id as groupId, title, color, created_at as createdAt, updated_at as updatedAt FROM notes WHERE folder_id = ? ORDER BY sort_order ASC', [args.notebook_id])
        : query('SELECT id, folder_id as notebookId, group_id as groupId, title, color, created_at as createdAt, updated_at as updatedAt FROM notes ORDER BY sort_order ASC')
      return notes.map((n) => ({
        ...n,
        notebookName: folderMap[n.notebookId] || '',
        groupName: n.groupId ? (groupMap[n.groupId] || '') : null,
        groupId: n.groupId || null,
        color: n.color || null,
      }))
    }

    case 'get_note': {
      const note = queryOne('SELECT id, folder_id as notebookId, title, content, color, created_at as createdAt, updated_at as updatedAt FROM notes WHERE id = ?', [args.note_id])
      if (!note) throw new Error(`Note not found: ${args.note_id}`)
      const nb = queryOne('SELECT name FROM folders WHERE id = ?', [note.notebookId])
      return {
        id: note.id,
        title: note.title,
        notebookId: note.notebookId,
        notebookName: nb?.name || '',
        color: note.color || null,
        content: contentToText(note.content),
        createdAt: note.createdAt,
        updatedAt: note.updatedAt,
      }
    }

    case 'search_notes': {
      const q = (args.query || '').toLowerCase().trim()
      if (!q) return []
      const folderMap = {}
      query('SELECT id, name FROM folders').forEach((f) => { folderMap[f.id] = f.name })
      return query('SELECT id, folder_id as notebookId, title, content, updated_at as updatedAt FROM notes')
        .filter((n) => n.title.toLowerCase().includes(q) || contentToText(n.content).toLowerCase().includes(q))
        .map((n) => {
          const text = contentToText(n.content)
          const idx = text.toLowerCase().indexOf(q)
          return {
            id: n.id, title: n.title,
            notebookId: n.notebookId, notebookName: folderMap[n.notebookId] || '',
            snippet: idx >= 0 ? '…' + text.slice(Math.max(0, idx - 40), idx + q.length + 60).trim() + '…' : text.slice(0, 100).trim() + '…',
            updatedAt: n.updatedAt,
          }
        })
    }

    case 'import_from_url': {
      const nb = queryOne('SELECT name FROM folders WHERE id = ?', [args.notebook_id])
      if (!nb) throw new Error(`Notebook not found: ${args.notebook_id}`)
      let groupId = null
      if (args.group_id) {
        const grp = queryOne('SELECT folder_id FROM note_groups WHERE id = ?', [args.group_id])
        if (!grp) throw new Error(`Note group not found: ${args.group_id}`)
        if (grp.folder_id !== args.notebook_id) throw new Error(`Note group ${args.group_id} does not belong to notebook ${args.notebook_id}`)
        groupId = args.group_id
      }
      const res = await fetch(args.url, { headers: { 'User-Agent': FETCH_UA } })
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${args.url}`)
      const rawHtml = await res.text()
      const titleMatch = rawHtml.match(/<title[^>]*>([^<]*)<\/title>/i)
      const pageTitle = args.title || (titleMatch ? titleMatch[1].trim().replace(/\s+/g, ' ') : new URL(args.url).hostname)
      const imageMap = args.include_images ? await buildImageMap(rawHtml, args.url, args.max_images ?? 20) : null
      const tiptapDoc = htmlToTiptap(rawHtml, imageMap)
      const maxRow = queryOne('SELECT COALESCE(MAX(sort_order), -1) AS m FROM notes WHERE folder_id = ?', [args.notebook_id])
      const id = randomUUID()
      const now = today()
      execute(
        'INSERT INTO notes (id, folder_id, group_id, title, content, color, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, args.notebook_id, groupId, pageTitle, JSON.stringify(tiptapDoc), args.color || '', (maxRow?.m ?? -1) + 1, now, now]
      )
      return { id, title: pageTitle, notebookId: args.notebook_id, notebookName: nb.name, sourceUrl: args.url, createdAt: now, updatedAt: now }
    }

    case 'import_from_file': {
      const nb = queryOne('SELECT name FROM folders WHERE id = ?', [args.notebook_id])
      if (!nb) throw new Error(`Notebook not found: ${args.notebook_id}`)
      if (!existsSync(args.file_path)) throw new Error(`File not found: ${args.file_path}`)
      let groupId = null
      if (args.group_id) {
        const grp = queryOne('SELECT folder_id FROM note_groups WHERE id = ?', [args.group_id])
        if (!grp) throw new Error(`Note group not found: ${args.group_id}`)
        if (grp.folder_id !== args.notebook_id) throw new Error(`Note group ${args.group_id} does not belong to notebook ${args.notebook_id}`)
        groupId = args.group_id
      }
      const rawHtml = readFileSync(args.file_path, 'utf8')
      const titleMatch = rawHtml.match(/<title[^>]*>([^<]*)<\/title>/i)
      const fileTitle = args.title || (titleMatch ? titleMatch[1].trim().replace(/\s+/g, ' ') : args.file_path.split('/').pop())
      const tiptapDoc = htmlToTiptap(rawHtml, null)
      const maxRow = queryOne('SELECT COALESCE(MAX(sort_order), -1) AS m FROM notes WHERE folder_id = ?', [args.notebook_id])
      const id = randomUUID()
      const now = today()
      execute(
        'INSERT INTO notes (id, folder_id, group_id, title, content, color, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, args.notebook_id, groupId, fileTitle, JSON.stringify(tiptapDoc), args.color || '', (maxRow?.m ?? -1) + 1, now, now]
      )
      return { id, title: fileTitle, notebookId: args.notebook_id, notebookName: nb.name, sourceFile: args.file_path, createdAt: now, updatedAt: now }
    }

    case 'create_note': {
      const nb = queryOne('SELECT name FROM folders WHERE id = ?', [args.notebook_id])
      if (!nb) throw new Error(`Notebook not found: ${args.notebook_id}`)
      let groupId = null
      let groupName = null
      if (args.group_id) {
        const grp = queryOne('SELECT name, folder_id FROM note_groups WHERE id = ?', [args.group_id])
        if (!grp) throw new Error(`Note group not found: ${args.group_id}`)
        if (grp.folder_id !== args.notebook_id) throw new Error(`Note group ${args.group_id} does not belong to notebook ${args.notebook_id}`)
        groupId = args.group_id
        groupName = grp.name
      }
      const maxRow = queryOne('SELECT COALESCE(MAX(sort_order), -1) AS m FROM notes WHERE folder_id = ?', [args.notebook_id])
      const id = randomUUID()
      const now = today()
      execute(
        'INSERT INTO notes (id, folder_id, group_id, title, content, color, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, args.notebook_id, groupId, args.title, JSON.stringify(textToContent(args.content || '')), args.color || '', (maxRow?.m ?? -1) + 1, now, now]
      )
      return { id, title: args.title, notebookId: args.notebook_id, notebookName: nb.name, groupId, groupName, color: args.color || null, createdAt: now, updatedAt: now }
    }

    case 'update_note': {
      const note = queryOne('SELECT id, folder_id, title, content, color, group_id FROM notes WHERE id = ?', [args.note_id])
      if (!note) throw new Error(`Note not found: ${args.note_id}`)
      const now = today()
      const newTitle   = args.title   !== undefined ? args.title                                   : note.title
      const newContent = args.content !== undefined ? JSON.stringify(textToContent(args.content))  : note.content
      const newColor   = args.color   !== undefined ? args.color                                   : note.color
      let newGroupId   = note.group_id
      if (args.group_id !== undefined) {
        if (args.group_id === '' || args.group_id === null) {
          newGroupId = null
        } else {
          const grp = queryOne('SELECT folder_id FROM note_groups WHERE id = ?', [args.group_id])
          if (!grp) throw new Error(`Note group not found: ${args.group_id}`)
          if (grp.folder_id !== note.folder_id) throw new Error(`Note group ${args.group_id} does not belong to the note's notebook`)
          newGroupId = args.group_id
        }
      }
      execute('UPDATE notes SET title = ?, content = ?, color = ?, group_id = ?, updated_at = ? WHERE id = ?', [newTitle, newContent, newColor, newGroupId, now, args.note_id])
      return { id: args.note_id, title: newTitle, color: newColor || null, groupId: newGroupId || null, updatedAt: now }
    }

    case 'delete_note': {
      if (!queryOne('SELECT id FROM notes WHERE id = ?', [args.note_id])) throw new Error(`Note not found: ${args.note_id}`)
      execute('DELETE FROM notes WHERE id = ?', [args.note_id])
      return { deleted: args.note_id }
    }

    case 'create_notebook': {
      const maxRow = queryOne('SELECT COALESCE(MAX(sort_order), -1) AS m FROM folders')
      const id = randomUUID()
      const now = today()
      execute(
        'INSERT INTO folders (id, name, color, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        [id, args.name, args.color || '', (maxRow?.m ?? -1) + 1, now, now]
      )
      return { id, name: args.name, color: args.color || null, createdAt: now }
    }

    case 'update_notebook': {
      const nb = queryOne('SELECT id, name, color FROM folders WHERE id = ?', [args.notebook_id])
      if (!nb) throw new Error(`Notebook not found: ${args.notebook_id}`)
      const now = today()
      const newName  = args.name  !== undefined ? args.name  : nb.name
      const newColor = args.color !== undefined ? args.color : nb.color
      execute('UPDATE folders SET name = ?, color = ?, updated_at = ? WHERE id = ?', [newName, newColor, now, args.notebook_id])
      return { id: args.notebook_id, name: newName, color: newColor || null, updatedAt: now }
    }

    case 'delete_notebook': {
      const nb = queryOne('SELECT name FROM folders WHERE id = ?', [args.notebook_id])
      if (!nb) throw new Error(`Notebook not found: ${args.notebook_id}`)
      execute('DELETE FROM folders WHERE id = ?', [args.notebook_id])
      return { deleted: args.notebook_id, name: nb.name }
    }

    case 'move_note': {
      if (!queryOne('SELECT id FROM notes WHERE id = ?', [args.note_id])) throw new Error(`Note not found: ${args.note_id}`)
      const nb = queryOne('SELECT name FROM folders WHERE id = ?', [args.notebook_id])
      if (!nb) throw new Error(`Notebook not found: ${args.notebook_id}`)
      let newGroupId = null
      let groupName = null
      if (args.group_id !== undefined && args.group_id !== '') {
        const grp = queryOne('SELECT name, folder_id FROM note_groups WHERE id = ?', [args.group_id])
        if (!grp) throw new Error(`Note group not found: ${args.group_id}`)
        if (grp.folder_id !== args.notebook_id) throw new Error(`Note group ${args.group_id} does not belong to notebook ${args.notebook_id}`)
        newGroupId = args.group_id
        groupName = grp.name
      }
      const maxRow = queryOne('SELECT COALESCE(MAX(sort_order), -1) AS m FROM notes WHERE folder_id = ?', [args.notebook_id])
      execute('UPDATE notes SET folder_id = ?, group_id = ?, sort_order = ? WHERE id = ?', [args.notebook_id, newGroupId, (maxRow?.m ?? -1) + 1, args.note_id])
      return { id: args.note_id, movedTo: args.notebook_id, notebookName: nb.name, groupId: newGroupId, groupName }
    }

    case 'move_notes': {
      const dest = queryOne('SELECT name FROM folders WHERE id = ?', [args.notebook_id])
      if (!dest) throw new Error(`Destination notebook not found: ${args.notebook_id}`)

      let destGroupId = null
      let destGroupName = null
      if (args.group_id !== undefined && args.group_id !== '') {
        const grp = queryOne('SELECT name, folder_id FROM note_groups WHERE id = ?', [args.group_id])
        if (!grp) throw new Error(`Note group not found: ${args.group_id}`)
        if (grp.folder_id !== args.notebook_id) throw new Error(`Note group ${args.group_id} does not belong to notebook ${args.notebook_id}`)
        destGroupId = args.group_id
        destGroupName = grp.name
      }

      const hasIds   = Array.isArray(args.note_ids) && args.note_ids.length > 0
      const hasTitle = typeof args.title_contains === 'string' && args.title_contains.trim() !== ''
      const hasColor = typeof args.color === 'string' && args.color.trim() !== ''
      if (!hasIds && !hasTitle && !hasColor) {
        throw new Error('Provide at least one filter: note_ids, title_contains, or color.')
      }

      // Build candidate pool from source notebook or all notes
      const pool = args.source_notebook_id
        ? query('SELECT id, folder_id, title, color FROM notes WHERE folder_id = ?', [args.source_notebook_id])
        : query('SELECT id, folder_id, title, color FROM notes')

      const matched = pool.filter((n) => {
        if (n.folder_id === args.notebook_id) return false // already in dest
        if (hasIds   && !args.note_ids.includes(n.id)) return false
        if (hasTitle && !n.title.toLowerCase().includes(args.title_contains.toLowerCase().trim())) return false
        if (hasColor && n.color.toLowerCase() !== args.color.toLowerCase().trim()) return false
        return true
      })

      if (matched.length === 0) return { moved: 0, ids: [] }

      const maxRow = queryOne('SELECT COALESCE(MAX(sort_order), -1) AS m FROM notes WHERE folder_id = ?', [args.notebook_id])
      let nextOrder = (maxRow?.m ?? -1) + 1

      executeMany((db) => {
        for (const note of matched) {
          db.run('UPDATE notes SET folder_id = ?, group_id = ?, sort_order = ? WHERE id = ?', [args.notebook_id, destGroupId, nextOrder++, note.id])
        }
      })

      return { moved: matched.length, destinationNotebook: dest.name, groupId: destGroupId, groupName: destGroupName, ids: matched.map((n) => n.id) }
    }

    case 'list_note_groups': {
      const folderMap = {}
      query('SELECT id, name FROM folders').forEach((f) => { folderMap[f.id] = f.name })
      const groups = args.notebook_id
        ? query("SELECT id, folder_id as notebookId, name, color, sort_order as sortOrder, is_collapsed as isCollapsed FROM note_groups WHERE folder_id = ? AND (deleted_at IS NULL OR deleted_at = '') ORDER BY sort_order ASC", [args.notebook_id])
        : query("SELECT id, folder_id as notebookId, name, color, sort_order as sortOrder, is_collapsed as isCollapsed FROM note_groups WHERE (deleted_at IS NULL OR deleted_at = '') ORDER BY sort_order ASC")
      return groups.map((g) => ({
        ...g,
        notebookName: folderMap[g.notebookId] || '',
        color: g.color || null,
        isCollapsed: !!g.isCollapsed,
      }))
    }

    case 'create_note_group': {
      const nb = queryOne('SELECT name FROM folders WHERE id = ?', [args.notebook_id])
      if (!nb) throw new Error(`Notebook not found: ${args.notebook_id}`)
      const maxRow = queryOne('SELECT COALESCE(MAX(sort_order), -1) AS m FROM note_groups WHERE folder_id = ?', [args.notebook_id])
      const id = randomUUID()
      execute(
        'INSERT INTO note_groups (id, folder_id, name, color, sort_order, is_collapsed) VALUES (?, ?, ?, ?, ?, 0)',
        [id, args.notebook_id, args.name, args.color || '', (maxRow?.m ?? -1) + 1]
      )
      return { id, notebookId: args.notebook_id, notebookName: nb.name, name: args.name, color: args.color || null, isCollapsed: false }
    }

    case 'update_note_group': {
      const grp = queryOne('SELECT id, name, color, is_collapsed FROM note_groups WHERE id = ?', [args.group_id])
      if (!grp) throw new Error(`Note group not found: ${args.group_id}`)
      const newName        = args.name         !== undefined ? args.name                                : grp.name
      const newColor       = args.color        !== undefined ? args.color                               : grp.color
      const newIsCollapsed = args.is_collapsed !== undefined ? (args.is_collapsed ? 1 : 0)              : grp.is_collapsed
      execute('UPDATE note_groups SET name = ?, color = ?, is_collapsed = ? WHERE id = ?', [newName, newColor, newIsCollapsed, args.group_id])
      return { id: args.group_id, name: newName, color: newColor || null, isCollapsed: !!newIsCollapsed }
    }

    case 'delete_note_group': {
      const grp = queryOne('SELECT name FROM note_groups WHERE id = ?', [args.group_id])
      if (!grp) throw new Error(`Note group not found: ${args.group_id}`)
      executeMany((db) => {
        db.run('UPDATE notes SET group_id = NULL WHERE group_id = ?', [args.group_id])
        db.run('DELETE FROM note_groups WHERE id = ?', [args.group_id])
      })
      return { deleted: args.group_id, name: grp.name }
    }

    default:
      throw new Error(`Unknown tool: ${name}`)
  }
}

// ── MCP Server ────────────────────────────────────────────────────────────────

const server = new Server(
  { name: 'wip-notes', version: '0.15.2' },
  { capabilities: { tools: {} } }
)

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params
  try {
    const result = await handleTool(name, args || {})
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  } catch (err) {
    return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true }
  }
})

const transport = new StdioServerTransport()
await server.connect(transport)
