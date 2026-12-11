import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

// Runs the real server against a temp DB laid out like the WIP Notes app's
// (rollback journal, foreign keys), and plays the app's part with a second
// SQLite connection in another process so the two contend for file locks.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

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
    INSERT INTO folders (id, name, sort_order, created_at, updated_at) VALUES ('nb1', 'Notebook', 0, '2026-01-01', '2026-01-01');
    INSERT INTO notes (id, folder_id, title, sort_order, created_at, updated_at) VALUES ('app-note', 'nb1', 'App note', 0, '2026-01-01', '2026-01-01');
    INSERT INTO notes (id, folder_id, title, sort_order, created_at, updated_at) VALUES ('mcp-note', 'nb1', 'MCP note', 1, '2026-01-01', '2026-01-01');
  `)
  db.close()
}

// Another process takes the write lock, edits a row, holds the lock for
// holdMs (or until release() when holdMs is null), then commits, the way the
// app's own connection would.
function holdWriteLock(holdMs, title) {
  const script = `
    const Database = require(${JSON.stringify(join(ROOT, 'node_modules', 'better-sqlite3'))})
    const db = new Database(${JSON.stringify(dbPath)})
    db.exec('BEGIN IMMEDIATE')
    db.prepare("UPDATE notes SET title = ? WHERE id = 'app-note'").run(${JSON.stringify(title)})
    process.stdout.write('locked\\n')
    ${holdMs === null
      ? "require('fs').readSync(0, Buffer.alloc(1))"
      : `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${holdMs})`}
    db.exec('COMMIT')
    db.close()
  `
  const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'inherit'] })
  const locked = new Promise((resolve) => child.stdout.once('data', resolve))
  const exited = new Promise((resolve) => child.on('exit', resolve))
  return { locked, exited, release: () => child.stdin.end() }
}

async function call(name, args) {
  const res = await client.callTool({ name, arguments: args })
  return { isError: !!res.isError, text: res.content[0].text }
}

function readTitle(id) {
  const db = new Database(dbPath, { readonly: true })
  const row = db.prepare('SELECT title FROM notes WHERE id = ?').get(id)
  db.close()
  return row?.title
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'wip-notes-mcp-test-'))
  dbPath = join(dir, 'wip-notes.db')
  createAppDb(dbPath)
  client = new Client({ name: 'db-locking-test', version: '0.0.0' })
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

test('write waits for a lock held by the app, and both edits survive', async () => {
  const app = holdWriteLock(1500, 'Edited in app')
  await app.locked
  const started = Date.now()
  const res = await call('update_note', { note_id: 'mcp-note', title: 'Edited by MCP' })
  const waited = Date.now() - started
  await app.exited

  assert.equal(res.isError, false, res.text)
  assert.ok(waited >= 1000, `expected the write to wait for the lock, returned after ${waited}ms`)
  assert.equal(readTitle('app-note'), 'Edited in app')
  assert.equal(readTitle('mcp-note'), 'Edited by MCP')
})

test('write fails cleanly after busy_timeout instead of overwriting the app', async () => {
  const app = holdWriteLock(null, 'Held past the timeout')
  await app.locked
  const res = await call('update_note', { note_id: 'mcp-note', title: 'Should not land' })
  app.release()
  await app.exited

  assert.equal(res.isError, true)
  assert.match(res.text, /database is locked/)
  assert.equal(readTitle('app-note'), 'Held past the timeout')
  assert.equal(readTitle('mcp-note'), 'Edited by MCP')
  const db = new Database(dbPath, { readonly: true })
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok')
  db.close()
})

test('reads still see the app\'s committed edits', async () => {
  const res = await call('get_note', { note_id: 'app-note' })
  assert.equal(JSON.parse(res.text).title, 'Held past the timeout')
})

test('a failed write inside a transaction leaves nothing behind', async () => {
  const before = await call('list_notes', {})
  const res = await call('create_note', { notebook_id: 'nb1', title: 'x', group_id: 'no-such-group' })
  assert.equal(res.isError, true)
  assert.match(res.text, /Note group not found: no-such-group/)
  const afterList = await call('list_notes', {})
  assert.equal(afterList.text, before.text)
})
