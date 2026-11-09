import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

// Seeds trashed rows the way the WIP Notes app leaves them: a trashed
// notebook's notes keep deleted_at NULL, and a trashed group's notes keep
// their group_id. The MCP must treat all of them as gone.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TRASHED = '2026-10-01T12:00:00.000Z'

let dir, dbPath, client

function createAppDb(path) {
  const db = new Database(path)
  db.pragma('journal_mode = DELETE')
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE folders (id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT '', deleted_at TEXT);
    CREATE TABLE note_groups (id TEXT PRIMARY KEY, folder_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT 'Group',
      sort_order INTEGER NOT NULL DEFAULT 0, is_collapsed INTEGER NOT NULL DEFAULT 0, color TEXT NOT NULL DEFAULT '', deleted_at TEXT,
      FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE);
    CREATE TABLE notes (id TEXT PRIMARY KEY, folder_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', content TEXT NOT NULL DEFAULT '{}',
      color TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      group_id TEXT, deleted_at TEXT, FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE);
    CREATE TABLE prefs (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `)
  const folder = db.prepare('INSERT INTO folders (id, name, sort_order, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?)')
  folder.run('nb-live', 'Live', 0, '2026-01-01', '2026-01-01', null)
  folder.run('nb-trash', 'Trashed notebook', 7, '2026-01-01', '2026-01-01', TRASHED)
  const group = db.prepare('INSERT INTO note_groups (id, folder_id, name, sort_order, deleted_at) VALUES (?, ?, ?, ?, ?)')
  group.run('g-live', 'nb-live', 'Live group', 0, null)
  group.run('g-trash', 'nb-live', 'Trashed group', 5, TRASHED)
  group.run('g-in-trashed-nb', 'nb-trash', 'Group in trashed notebook', 0, null)
  const note = db.prepare('INSERT INTO notes (id, folder_id, group_id, title, sort_order, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  note.run('n-live', 'nb-live', 'g-live', 'Findme live', 0, '2026-01-01', '2026-01-01', null)
  note.run('n-in-trashed-group', 'nb-live', 'g-trash', 'Findme ungrouped by trash', 1, '2026-01-01', '2026-01-01', null)
  note.run('n-trash', 'nb-live', null, 'Findme trashed note', 9, '2026-01-01', '2026-01-01', TRASHED)
  note.run('n-in-trashed-nb', 'nb-trash', null, 'Findme in trashed notebook', 0, '2026-01-01', '2026-01-01', null)
  db.close()
}

async function call(name, args = {}) {
  const res = await client.callTool({ name, arguments: args })
  const text = res.content[0].text
  return { isError: !!res.isError, text, data: res.isError ? null : JSON.parse(text) }
}

function sortOrderOf(table, id) {
  const db = new Database(dbPath, { readonly: true })
  const row = db.prepare(`SELECT sort_order FROM ${table} WHERE id = ?`).get(id)
  db.close()
  return row.sort_order
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'wip-notes-mcp-soft-delete-'))
  dbPath = join(dir, 'wip-notes.db')
  createAppDb(dbPath)
  client = new Client({ name: 'soft-delete-test', version: '0.0.0' })
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, 'index.js')],
    env: { ...process.env, WIP_NOTES_DB: dbPath },
  }))
})

after(async () => {
  await client?.close()
  rmSync(dir, { recursive: true, force: true })
})

test('list_notebooks hides trashed notebooks and does not count trashed notes', async () => {
  const { data } = await call('list_notebooks')
  assert.deepEqual(data.map((nb) => nb.id), ['nb-live'])
  assert.equal(data[0].noteCount, 2)
})

test('list_notes hides trashed notes and notes in trashed notebooks', async () => {
  const { data } = await call('list_notes')
  assert.deepEqual(data.map((n) => n.id), ['n-live', 'n-in-trashed-group'])
  assert.equal((await call('list_notes', { notebook_id: 'nb-trash' })).data.length, 0)
})

test('list_notes reports a note in a trashed group as ungrouped', async () => {
  const { data } = await call('list_notes', { notebook_id: 'nb-live' })
  const byId = Object.fromEntries(data.map((n) => [n.id, n]))
  assert.equal(byId['n-live'].groupId, 'g-live')
  assert.equal(byId['n-live'].groupName, 'Live group')
  assert.equal(byId['n-in-trashed-group'].groupId, null)
  assert.equal(byId['n-in-trashed-group'].groupName, null)
})

test('get_note treats trashed notes and notes in trashed notebooks as not found', async () => {
  assert.equal((await call('get_note', { note_id: 'n-live' })).isError, false)
  for (const id of ['n-trash', 'n-in-trashed-nb']) {
    const res = await call('get_note', { note_id: id })
    assert.equal(res.isError, true)
    assert.match(res.text, new RegExp(`Note not found: ${id}`))
  }
})

test('search_notes only matches live notes', async () => {
  const { data } = await call('search_notes', { query: 'findme' })
  assert.deepEqual(data.map((n) => n.id).sort(), ['n-in-trashed-group', 'n-live'])
})

test('list_note_groups hides trashed groups and groups in trashed notebooks', async () => {
  const { data } = await call('list_note_groups')
  assert.deepEqual(data.map((g) => g.id), ['g-live'])
})

test('writes reject trashed notebooks, groups and notes', async () => {
  const cases = [
    ['create_note', { notebook_id: 'nb-trash', title: 'x' }, /Notebook not found: nb-trash/],
    ['create_note', { notebook_id: 'nb-live', title: 'x', group_id: 'g-trash' }, /Note group not found: g-trash/],
    ['update_note', { note_id: 'n-trash', title: 'x' }, /Note not found: n-trash/],
    ['update_note', { note_id: 'n-in-trashed-nb', title: 'x' }, /Note not found: n-in-trashed-nb/],
    ['move_note', { note_id: 'n-trash', notebook_id: 'nb-live' }, /Note not found: n-trash/],
    ['move_note', { note_id: 'n-live', notebook_id: 'nb-trash' }, /Notebook not found: nb-trash/],
    ['update_notebook', { notebook_id: 'nb-trash', name: 'x' }, /Notebook not found: nb-trash/],
    ['create_note_group', { notebook_id: 'nb-trash', name: 'x' }, /Notebook not found: nb-trash/],
    ['update_note_group', { group_id: 'g-trash', name: 'x' }, /Note group not found: g-trash/],
    ['update_note_group', { group_id: 'g-in-trashed-nb', name: 'x' }, /Note group not found: g-in-trashed-nb/],
  ]
  for (const [tool, args, error] of cases) {
    const res = await call(tool, args)
    assert.equal(res.isError, true, `${tool} ${JSON.stringify(args)} should fail`)
    assert.match(res.text, error)
  }
})

test('move_notes never picks up trashed notes', async () => {
  const { data: nb } = await call('create_notebook', { name: 'Destination' })
  const { data } = await call('move_notes', { notebook_id: nb.id, title_contains: 'findme' })
  assert.deepEqual(data.ids.sort(), ['n-in-trashed-group', 'n-live'])
  assert.equal((await call('get_note', { note_id: 'n-trash' })).isError, true)
  await call('move_notes', { notebook_id: 'nb-live', note_ids: data.ids })
})

test('new sort_order slots ignore trashed rows, matching the app', async () => {
  // Live notes in nb-live sit at 0 and 1 (move_notes above appended them
  // back at 0 and 1); the trashed note at 9 must not push the slot to 10
  const { data: note } = await call('create_note', { notebook_id: 'nb-live', title: 'New' })
  assert.equal(sortOrderOf('notes', note.id), 2)
  // Live group at 0, trashed group at 5
  const { data: group } = await call('create_note_group', { notebook_id: 'nb-live', name: 'New group' })
  assert.equal(sortOrderOf('note_groups', group.id), 1)
})

function rowOf(table, id) {
  const db = new Database(dbPath, { readonly: true })
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id)
  db.close()
  return row
}

test('delete tools trash rows instead of removing them, like the app', async () => {
  const { data: nb } = await call('create_notebook', { name: 'Doomed' })
  const { data: grp } = await call('create_note_group', { notebook_id: nb.id, name: 'Doomed group' })
  const { data: grouped } = await call('create_note', { notebook_id: nb.id, title: 'Grouped', group_id: grp.id })
  const { data: loose } = await call('create_note', { notebook_id: nb.id, title: 'Loose' })

  await call('delete_note', { note_id: loose.id })
  assert.ok(rowOf('notes', loose.id).deleted_at)
  assert.equal((await call('get_note', { note_id: loose.id })).isError, true)

  await call('delete_note_group', { group_id: grp.id })
  assert.ok(rowOf('note_groups', grp.id).deleted_at)
  assert.equal(rowOf('notes', grouped.id).group_id, grp.id)
  assert.equal(rowOf('notes', grouped.id).deleted_at, null)
  const { data: listed } = await call('list_notes', { notebook_id: nb.id })
  assert.deepEqual(listed.map((n) => [n.id, n.groupId]), [[grouped.id, null]])

  await call('delete_notebook', { notebook_id: nb.id })
  assert.ok(rowOf('folders', nb.id).deleted_at)
  assert.equal(rowOf('notes', grouped.id).deleted_at, null)
  assert.equal((await call('get_note', { note_id: grouped.id })).isError, true)
})

test('delete tools treat already-trashed rows as not found', async () => {
  const cases = [
    ['delete_note', { note_id: 'n-trash' }, /Note not found: n-trash/],
    ['delete_note', { note_id: 'n-in-trashed-nb' }, /Note not found: n-in-trashed-nb/],
    ['delete_notebook', { notebook_id: 'nb-trash' }, /Notebook not found: nb-trash/],
    ['delete_note_group', { group_id: 'g-trash' }, /Note group not found: g-trash/],
    ['delete_note_group', { group_id: 'g-in-trashed-nb' }, /Note group not found: g-in-trashed-nb/],
  ]
  for (const [tool, args, error] of cases) {
    const res = await call(tool, args)
    assert.equal(res.isError, true, `${tool} ${JSON.stringify(args)} should fail`)
    assert.match(res.text, error)
  }
  assert.equal(rowOf('notes', 'n-trash').deleted_at, TRASHED)
  assert.equal(rowOf('folders', 'nb-trash').deleted_at, TRASHED)
})
