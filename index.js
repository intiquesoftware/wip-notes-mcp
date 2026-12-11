#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import Database from 'better-sqlite3'
import { readFileSync, existsSync } from 'fs'
import { randomUUID } from 'crypto'
import { homedir } from 'os'
import { join } from 'path'
import { htmlToTiptap, buildImageMap, FETCH_UA } from './html-to-tiptap.js'
import { assertPlainText } from './content-guard.js'

// ── Database path ─────────────────────────────────────────────────────────────

const DB_PATH =
  process.env.WIP_NOTES_DB ||
  join(homedir(), 'Library', 'Application Support', 'WIP Notes', 'wip-notes.db')

if (!existsSync(DB_PATH)) {
  process.stderr.write(`WIP Notes database not found at: ${DB_PATH}\n`)
  process.stderr.write(`Set WIP_NOTES_DB env var to override the path.\n`)
  process.exit(1)
}

// The WIP Notes app keeps its own better-sqlite3 connection open on this file
// (rollback journal, foreign_keys ON). Going through SQLite rather than
// reading and rewriting the whole file means our writes take SQLite's file
// locks, wait for the app (busy_timeout) instead of overwriting its edits,
// and touch only the rows they change. Journal mode is left as the app set it.
const BUSY_TIMEOUT_MS = 5000

// Fresh connection per call so we always see current app data
function openDb() {
  const db = new Database(DB_PATH, { fileMustExist: true, timeout: BUSY_TIMEOUT_MS })
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`)
  db.pragma('foreign_keys = ON')
  return db
}

// ── SQLite helpers ────────────────────────────────────────────────────────────

// better-sqlite3 rejects undefined; bind it as NULL like sql.js did
function bindable(params) {
  return params.map((p) => (p === undefined ? null : p))
}

function all(db, sql, params = []) {
  return db.prepare(sql).all(bindable(params))
}

function one(db, sql, params = []) {
  return all(db, sql, params)[0] ?? null
}

function run(db, sql, params = []) {
  return db.prepare(sql).run(bindable(params))
}

// Read-only query — opens, reads, closes
function query(sql, params = []) {
  const db = openDb()
  try {
    return all(db, sql, params)
  } finally {
    db.close()
  }
}

function queryOne(sql, params = []) {
  return query(sql, params)[0] ?? null
}

// Read-only — opens, runs fn(db), closes
function read(fn) {
  const db = openDb()
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

// ── Trash ─────────────────────────────────────────────────────────────────────

// The app soft-deletes: trashed rows get a deleted_at timestamp and every app
// query skips them. Trashing a notebook leaves its notes' deleted_at NULL, and
// trashing a group leaves its notes' group_id pointing at it (the app's undo
// relies on both), so a note is live only while it and its notebook are, and
// it is grouped only while its group is live. Lookups return null for trashed
// rows, so callers report them as not found.

function liveNotebook(db, id) {
  return one(db, 'SELECT id, name, color FROM folders WHERE id = ? AND deleted_at IS NULL', [id])
}

function liveGroup(db, id) {
  return one(db, `
    SELECT g.id, g.folder_id, g.name, g.color, g.is_collapsed
    FROM note_groups g JOIN folders f ON f.id = g.folder_id
    WHERE g.id = ? AND g.deleted_at IS NULL AND f.deleted_at IS NULL
  `, [id])
}

function liveNote(db, id) {
  return one(db, `
    SELECT n.id, n.folder_id, n.title, n.content, n.color, n.group_id
    FROM notes n JOIN folders f ON f.id = n.folder_id
    WHERE n.id = ? AND n.deleted_at IS NULL AND f.deleted_at IS NULL
  `, [id])
}

// A note whose group is trashed reads as ungrouped
function liveGroupId(db, groupId) {
  return groupId && liveGroup(db, groupId) ? groupId : null
}

// Next sort_order slot among live rows, matching the app's own MAX lookups
function nextSortOrder(db, table, folderId) {
  const row = folderId === undefined
    ? one(db, `SELECT COALESCE(MAX(sort_order), -1) AS m FROM ${table} WHERE deleted_at IS NULL`)
    : one(db, `SELECT COALESCE(MAX(sort_order), -1) AS m FROM ${table} WHERE folder_id = ? AND deleted_at IS NULL`, [folderId])
  return row.m + 1
}

// Runs fn(db) in one BEGIN IMMEDIATE transaction: takes the write lock up
// front (waiting up to busy_timeout while the app holds it), so the reads
// and row-level writes inside fn see one consistent state. Commits on
// return, rolls back if fn throws.
function transact(fn) {
  const db = openDb()
  try {
    return db.transaction(() => fn(db)).immediate()
  } finally {
    db.close()
  }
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
    description: 'Get the full content of a note. By default returns flattened plain text; pass raw: true to get the stored TipTap JSON instead, which is the only reliable way to verify a note actually contains rich-text content rather than literal HTML or markdown stored as a string.',
    inputSchema: {
      type: 'object',
      required: ['note_id'],
      properties: {
        note_id: { type: 'string', description: 'Note ID.' },
        raw: { type: 'boolean', description: 'Return the raw stored content (TipTap JSON string) instead of flattened plain text. Defaults to false.' },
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
    description: 'Create a note with RICH formatting — headings, checklists, tables, bold, italic, links. This is the only way to produce a new formatted note: read a local HTML file, preserving headings, bold, italic, lists, links, and tables. Use this instead of import_from_url when the file is on disk rather than hosted publicly, and instead of create_note whenever the note needs more than plain text.',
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
    name: 'update_from_file',
    description: "Update an EXISTING note with RICH formatting — headings, checklists, tables, bold, italic, links. This is the only way to give an existing note formatted content: read a local HTML file and replace the note's content with it, preserving the note's id, sort order, and creation date (update_note only accepts plain text and would flatten any rich formatting).",
    inputSchema: {
      type: 'object',
      required: ['note_id', 'file_path'],
      properties: {
        note_id:   { type: 'string', description: 'Note ID to update.' },
        file_path: { type: 'string', description: 'Absolute path to the local HTML file.' },
        title:     { type: 'string', description: "Override the note title. Defaults to the file's <title> tag if present, otherwise the note's existing title is kept." },
        group_id:  { type: 'string', description: 'Note group ID to reassign. Pass empty string to remove from any group. Omit to leave the current group unchanged.' },
      },
    },
  },
  {
    name: 'create_note',
    description: 'Create a note from PLAIN TEXT (paragraphs separated by newlines). Does NOT accept markdown or HTML — passing either throws an error. For headings, checklists, tables, bold, or links, use import_from_file instead.',
    inputSchema: {
      type: 'object',
      required: ['notebook_id', 'title'],
      properties: {
        notebook_id: { type: 'string', description: 'Notebook ID to create the note in.' },
        title:       { type: 'string', description: 'Note title.' },
        content:     { type: 'string', description: 'Plain text content. Paragraphs separated by newlines. Markdown/HTML is rejected — use import_from_file for rich formatting.' },
        color:       { type: 'string', description: 'Color label hex (e.g. #FF3B30 red, #FF9500 orange, #FFD60A yellow, #34C759 green, #007AFF blue, #AF52DE purple, #8E8E93 gray). Optional.' },
        group_id:    { type: 'string', description: 'Note group ID to place the note into. The group must belong to the same notebook. Optional.' },
      },
    },
  },
  {
    name: 'update_note',
    description: "Update a note's title, content, color label, and/or group assignment. The content field is PLAIN TEXT only and replaces existing content — it will flatten any rich formatting the note already has, and passing markdown or HTML throws an error. To update a note with rich content instead, use update_from_file.",
    inputSchema: {
      type: 'object',
      required: ['note_id'],
      properties: {
        note_id:  { type: 'string', description: 'Note ID.' },
        title:    { type: 'string', description: 'New title.' },
        content:  { type: 'string', description: 'New plain text content. Replaces existing content. Markdown/HTML is rejected — use update_from_file for rich formatting.' },
        color:    { type: 'string', description: 'New color label hex. Pass empty string to remove the label.' },
        group_id: { type: 'string', description: 'Note group ID to assign. Pass empty string to remove from any group (ungroup).' },
      },
    },
  },
  {
    name: 'delete_note',
    description: "Move a note to the trash, the same way deleting it in the WIP Notes app does. It disappears from every tool but stays in the database.",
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
    description: "Move a notebook to the trash, the same way deleting it in the WIP Notes app does. Its notes and groups disappear from every tool along with it but stay in the database.",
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
    description: "Move a note group to the trash, the same way deleting it in the WIP Notes app does. Its notes stay in the notebook and read as ungrouped.",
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
        LEFT JOIN notes n ON n.folder_id = f.id AND n.deleted_at IS NULL
        WHERE f.deleted_at IS NULL
        GROUP BY f.id
        ORDER BY f.sort_order ASC
      `).map((r) => ({ ...r, color: r.color || null }))
    }

    case 'list_notes': {
      const groupMap = {}
      query('SELECT id, name FROM note_groups WHERE deleted_at IS NULL').forEach((g) => { groupMap[g.id] = g.name })
      const select = `
        SELECT n.id, n.folder_id as notebookId, f.name as notebookName, n.group_id as groupId, n.title, n.color,
               n.created_at as createdAt, n.updated_at as updatedAt
        FROM notes n JOIN folders f ON f.id = n.folder_id
        WHERE n.deleted_at IS NULL AND f.deleted_at IS NULL`
      const notes = args.notebook_id
        ? query(`${select} AND n.folder_id = ? ORDER BY n.sort_order ASC`, [args.notebook_id])
        : query(`${select} ORDER BY n.sort_order ASC`)
      return notes.map((n) => {
        const groupId = n.groupId && n.groupId in groupMap ? n.groupId : null
        return {
          ...n,
          groupName: groupId ? groupMap[groupId] : null,
          groupId,
          color: n.color || null,
        }
      })
    }

    case 'get_note': {
      const note = queryOne(`
        SELECT n.id, n.folder_id as notebookId, f.name as notebookName, n.title, n.content, n.color,
               n.created_at as createdAt, n.updated_at as updatedAt
        FROM notes n JOIN folders f ON f.id = n.folder_id
        WHERE n.id = ? AND n.deleted_at IS NULL AND f.deleted_at IS NULL
      `, [args.note_id])
      if (!note) throw new Error(`Note not found: ${args.note_id}`)
      return {
        id: note.id,
        title: note.title,
        notebookId: note.notebookId,
        notebookName: note.notebookName,
        color: note.color || null,
        // raw: true returns the stored TipTap JSON as-is (self-verification —
        // a note broken by literal HTML/markdown reads back as flattened
        // plain text either way, so the flattened form alone can't confirm
        // a note was actually written correctly)
        content: args.raw ? note.content : contentToText(note.content),
        createdAt: note.createdAt,
        updatedAt: note.updatedAt,
      }
    }

    case 'search_notes': {
      const q = (args.query || '').toLowerCase().trim()
      if (!q) return []
      return query(`
        SELECT n.id, n.folder_id as notebookId, f.name as notebookName, n.title, n.content, n.updated_at as updatedAt
        FROM notes n JOIN folders f ON f.id = n.folder_id
        WHERE n.deleted_at IS NULL AND f.deleted_at IS NULL
      `)
        .filter((n) => n.title.toLowerCase().includes(q) || contentToText(n.content).toLowerCase().includes(q))
        .map((n) => {
          const text = contentToText(n.content)
          const idx = text.toLowerCase().indexOf(q)
          return {
            id: n.id, title: n.title,
            notebookId: n.notebookId, notebookName: n.notebookName,
            snippet: idx >= 0 ? '…' + text.slice(Math.max(0, idx - 40), idx + q.length + 60).trim() + '…' : text.slice(0, 100).trim() + '…',
            updatedAt: n.updatedAt,
          }
        })
    }

    case 'import_from_url': {
      const nb = read((db) => liveNotebook(db, args.notebook_id))
      if (!nb) throw new Error(`Notebook not found: ${args.notebook_id}`)
      let groupId = null
      if (args.group_id) {
        const grp = read((db) => liveGroup(db, args.group_id))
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
      // The fetch above is async, so it can't sit inside a transaction; the
      // sort_order slot is claimed in the same transaction as the insert.
      const id = randomUUID()
      const now = today()
      transact((db) => {
        run(db,
          'INSERT INTO notes (id, folder_id, group_id, title, content, color, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [id, args.notebook_id, groupId, pageTitle, JSON.stringify(tiptapDoc), args.color || '', nextSortOrder(db, 'notes', args.notebook_id), now, now]
        )
      })
      return { id, title: pageTitle, notebookId: args.notebook_id, notebookName: nb.name, sourceUrl: args.url, createdAt: now, updatedAt: now }
    }

    case 'import_from_file': return transact((db) => {
      const nb = liveNotebook(db, args.notebook_id)
      if (!nb) throw new Error(`Notebook not found: ${args.notebook_id}`)
      if (!existsSync(args.file_path)) throw new Error(`File not found: ${args.file_path}`)
      let groupId = null
      if (args.group_id) {
        const grp = liveGroup(db, args.group_id)
        if (!grp) throw new Error(`Note group not found: ${args.group_id}`)
        if (grp.folder_id !== args.notebook_id) throw new Error(`Note group ${args.group_id} does not belong to notebook ${args.notebook_id}`)
        groupId = args.group_id
      }
      const rawHtml = readFileSync(args.file_path, 'utf8')
      const titleMatch = rawHtml.match(/<title[^>]*>([^<]*)<\/title>/i)
      const fileTitle = args.title || (titleMatch ? titleMatch[1].trim().replace(/\s+/g, ' ') : args.file_path.split('/').pop())
      const tiptapDoc = htmlToTiptap(rawHtml, null)
      const id = randomUUID()
      const now = today()
      run(db,
        'INSERT INTO notes (id, folder_id, group_id, title, content, color, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, args.notebook_id, groupId, fileTitle, JSON.stringify(tiptapDoc), args.color || '', nextSortOrder(db, 'notes', args.notebook_id), now, now]
      )
      return { id, title: fileTitle, notebookId: args.notebook_id, notebookName: nb.name, sourceFile: args.file_path, createdAt: now, updatedAt: now }
    })

    case 'update_from_file': return transact((db) => {
      const note = liveNote(db, args.note_id)
      if (!note) throw new Error(`Note not found: ${args.note_id}`)
      if (!existsSync(args.file_path)) throw new Error(`File not found: ${args.file_path}`)
      let newGroupId = note.group_id
      if (args.group_id !== undefined) {
        if (args.group_id === '' || args.group_id === null) {
          newGroupId = null
        } else {
          const grp = liveGroup(db, args.group_id)
          if (!grp) throw new Error(`Note group not found: ${args.group_id}`)
          if (grp.folder_id !== note.folder_id) throw new Error(`Note group ${args.group_id} does not belong to the note's notebook`)
          newGroupId = args.group_id
        }
      }
      const rawHtml = readFileSync(args.file_path, 'utf8')
      const titleMatch = rawHtml.match(/<title[^>]*>([^<]*)<\/title>/i)
      // Unlike import_from_file's fallback to the file's basename, an update
      // keeps the note's existing title when neither an override nor a
      // <title> tag is present — a filename is a worse default than the
      // title the note already has.
      const newTitle = args.title || (titleMatch ? titleMatch[1].trim().replace(/\s+/g, ' ') : note.title)
      const tiptapDoc = htmlToTiptap(rawHtml, null)
      const now = today()
      run(db, 'UPDATE notes SET title = ?, content = ?, group_id = ?, updated_at = ? WHERE id = ?', [newTitle, JSON.stringify(tiptapDoc), newGroupId, now, args.note_id])
      return { id: args.note_id, title: newTitle, groupId: liveGroupId(db, newGroupId), sourceFile: args.file_path, updatedAt: now }
    })

    case 'create_note': {
      assertPlainText(args.content)
      return transact((db) => {
        const nb = liveNotebook(db, args.notebook_id)
        if (!nb) throw new Error(`Notebook not found: ${args.notebook_id}`)
        let groupId = null
        let groupName = null
        if (args.group_id) {
          const grp = liveGroup(db, args.group_id)
          if (!grp) throw new Error(`Note group not found: ${args.group_id}`)
          if (grp.folder_id !== args.notebook_id) throw new Error(`Note group ${args.group_id} does not belong to notebook ${args.notebook_id}`)
          groupId = args.group_id
          groupName = grp.name
        }
        const id = randomUUID()
        const now = today()
        run(db,
          'INSERT INTO notes (id, folder_id, group_id, title, content, color, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [id, args.notebook_id, groupId, args.title, JSON.stringify(textToContent(args.content || '')), args.color || '', nextSortOrder(db, 'notes', args.notebook_id), now, now]
        )
        return { id, title: args.title, notebookId: args.notebook_id, notebookName: nb.name, groupId, groupName, color: args.color || null, createdAt: now, updatedAt: now }
      })
    }

    case 'update_note': {
      assertPlainText(args.content)
      return transact((db) => {
        const note = liveNote(db, args.note_id)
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
            const grp = liveGroup(db, args.group_id)
            if (!grp) throw new Error(`Note group not found: ${args.group_id}`)
            if (grp.folder_id !== note.folder_id) throw new Error(`Note group ${args.group_id} does not belong to the note's notebook`)
            newGroupId = args.group_id
          }
        }
        run(db, 'UPDATE notes SET title = ?, content = ?, color = ?, group_id = ?, updated_at = ? WHERE id = ?', [newTitle, newContent, newColor, newGroupId, now, args.note_id])
        return { id: args.note_id, title: newTitle, color: newColor || null, groupId: liveGroupId(db, newGroupId), updatedAt: now }
      })
    }

    case 'delete_note': return transact((db) => {
      if (!liveNote(db, args.note_id)) throw new Error(`Note not found: ${args.note_id}`)
      run(db, 'UPDATE notes SET deleted_at = ? WHERE id = ?', [new Date().toISOString(), args.note_id])
      return { deleted: args.note_id }
    })

    case 'create_notebook': return transact((db) => {
      const id = randomUUID()
      const now = today()
      run(db,
        'INSERT INTO folders (id, name, color, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        [id, args.name, args.color || '', nextSortOrder(db, 'folders'), now, now]
      )
      return { id, name: args.name, color: args.color || null, createdAt: now }
    })

    case 'update_notebook': return transact((db) => {
      const nb = liveNotebook(db, args.notebook_id)
      if (!nb) throw new Error(`Notebook not found: ${args.notebook_id}`)
      const now = today()
      const newName  = args.name  !== undefined ? args.name  : nb.name
      const newColor = args.color !== undefined ? args.color : nb.color
      run(db, 'UPDATE folders SET name = ?, color = ?, updated_at = ? WHERE id = ?', [newName, newColor, now, args.notebook_id])
      return { id: args.notebook_id, name: newName, color: newColor || null, updatedAt: now }
    })

    case 'delete_notebook': return transact((db) => {
      const nb = liveNotebook(db, args.notebook_id)
      if (!nb) throw new Error(`Notebook not found: ${args.notebook_id}`)
      run(db, 'UPDATE folders SET deleted_at = ? WHERE id = ?', [new Date().toISOString(), args.notebook_id])
      return { deleted: args.notebook_id, name: nb.name }
    })

    case 'move_note': return transact((db) => {
      if (!liveNote(db, args.note_id)) throw new Error(`Note not found: ${args.note_id}`)
      const nb = liveNotebook(db, args.notebook_id)
      if (!nb) throw new Error(`Notebook not found: ${args.notebook_id}`)
      let newGroupId = null
      let groupName = null
      if (args.group_id !== undefined && args.group_id !== '') {
        const grp = liveGroup(db, args.group_id)
        if (!grp) throw new Error(`Note group not found: ${args.group_id}`)
        if (grp.folder_id !== args.notebook_id) throw new Error(`Note group ${args.group_id} does not belong to notebook ${args.notebook_id}`)
        newGroupId = args.group_id
        groupName = grp.name
      }
      run(db, 'UPDATE notes SET folder_id = ?, group_id = ?, sort_order = ? WHERE id = ?', [args.notebook_id, newGroupId, nextSortOrder(db, 'notes', args.notebook_id), args.note_id])
      return { id: args.note_id, movedTo: args.notebook_id, notebookName: nb.name, groupId: newGroupId, groupName }
    })

    case 'move_notes': return transact((db) => {
      const dest = liveNotebook(db, args.notebook_id)
      if (!dest) throw new Error(`Destination notebook not found: ${args.notebook_id}`)

      let destGroupId = null
      let destGroupName = null
      if (args.group_id !== undefined && args.group_id !== '') {
        const grp = liveGroup(db, args.group_id)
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

      // Build candidate pool of live notes from source notebook or all notebooks
      const select = `
        SELECT n.id, n.folder_id, n.title, n.color
        FROM notes n JOIN folders f ON f.id = n.folder_id
        WHERE n.deleted_at IS NULL AND f.deleted_at IS NULL`
      const pool = args.source_notebook_id
        ? all(db, `${select} AND n.folder_id = ?`, [args.source_notebook_id])
        : all(db, select)

      const matched = pool.filter((n) => {
        if (n.folder_id === args.notebook_id) return false // already in dest
        if (hasIds   && !args.note_ids.includes(n.id)) return false
        if (hasTitle && !n.title.toLowerCase().includes(args.title_contains.toLowerCase().trim())) return false
        if (hasColor && n.color.toLowerCase() !== args.color.toLowerCase().trim()) return false
        return true
      })

      if (matched.length === 0) return { moved: 0, ids: [] }

      let nextOrder = nextSortOrder(db, 'notes', args.notebook_id)

      for (const note of matched) {
        run(db, 'UPDATE notes SET folder_id = ?, group_id = ?, sort_order = ? WHERE id = ?', [args.notebook_id, destGroupId, nextOrder++, note.id])
      }

      return { moved: matched.length, destinationNotebook: dest.name, groupId: destGroupId, groupName: destGroupName, ids: matched.map((n) => n.id) }
    })

    case 'list_note_groups': {
      const select = `
        SELECT g.id, g.folder_id as notebookId, f.name as notebookName, g.name, g.color,
               g.sort_order as sortOrder, g.is_collapsed as isCollapsed
        FROM note_groups g JOIN folders f ON f.id = g.folder_id
        WHERE g.deleted_at IS NULL AND f.deleted_at IS NULL`
      const groups = args.notebook_id
        ? query(`${select} AND g.folder_id = ? ORDER BY g.sort_order ASC`, [args.notebook_id])
        : query(`${select} ORDER BY g.sort_order ASC`)
      return groups.map((g) => ({
        ...g,
        color: g.color || null,
        isCollapsed: !!g.isCollapsed,
      }))
    }

    case 'create_note_group': return transact((db) => {
      const nb = liveNotebook(db, args.notebook_id)
      if (!nb) throw new Error(`Notebook not found: ${args.notebook_id}`)
      const id = randomUUID()
      run(db,
        'INSERT INTO note_groups (id, folder_id, name, color, sort_order, is_collapsed) VALUES (?, ?, ?, ?, ?, 0)',
        [id, args.notebook_id, args.name, args.color || '', nextSortOrder(db, 'note_groups', args.notebook_id)]
      )
      return { id, notebookId: args.notebook_id, notebookName: nb.name, name: args.name, color: args.color || null, isCollapsed: false }
    })

    case 'update_note_group': return transact((db) => {
      const grp = liveGroup(db, args.group_id)
      if (!grp) throw new Error(`Note group not found: ${args.group_id}`)
      const newName        = args.name         !== undefined ? args.name                                : grp.name
      const newColor       = args.color        !== undefined ? args.color                               : grp.color
      const newIsCollapsed = args.is_collapsed !== undefined ? (args.is_collapsed ? 1 : 0)              : grp.is_collapsed
      run(db, 'UPDATE note_groups SET name = ?, color = ?, is_collapsed = ? WHERE id = ?', [newName, newColor, newIsCollapsed, args.group_id])
      return { id: args.group_id, name: newName, color: newColor || null, isCollapsed: !!newIsCollapsed }
    })

    case 'delete_note_group': return transact((db) => {
      const grp = liveGroup(db, args.group_id)
      if (!grp) throw new Error(`Note group not found: ${args.group_id}`)
      // Notes keep group_id so the app's undo can regroup them
      run(db, 'UPDATE note_groups SET deleted_at = ? WHERE id = ?', [new Date().toISOString(), args.group_id])
      return { deleted: args.group_id, name: grp.name }
    })

    default:
      throw new Error(`Unknown tool: ${name}`)
  }
}

// ── MCP Server ────────────────────────────────────────────────────────────────

const server = new Server(
  { name: 'wip-notes', version: '0.16.3' },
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
