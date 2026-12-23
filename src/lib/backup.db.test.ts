import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import pg from 'pg'

// Runs against a real Postgres when BACKUP_TEST_DATABASE_URL is set (CI sets it in the e2e job); needs pg_dump
// of the server's version or newer (PG_BIN picks one):
//   BACKUP_TEST_DATABASE_URL=postgres://… npx vitest run src/lib/backup.db.test.ts
// It creates its own database beside that one, so nothing in the shared test database is touched.
const BASE = process.env.BACKUP_TEST_DATABASE_URL
const name = `runf9_backup_${Date.now()}`
const fresh = BASE ? (() => { const u = new URL(BASE); u.pathname = `/${name}`; return u.toString() })() : ''
const run = promisify(execFile)

describe.skipIf(!BASE)('backup while people are working', () => {
  const admin = async (sql: string) => { const c = new pg.Client({ connectionString: BASE }); await c.connect(); try { await c.query(sql) } finally { await c.end() } }
  let dir = ''
  afterAll(async () => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); if (BASE) await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {}) })

  it('the restore drill passes although rows are written during the backup', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runf9-backup-'))
    await admin(`CREATE DATABASE ${name}`)
    const db = new pg.Client({ connectionString: fresh })
    await db.connect()
    let stop = false, during = 0
    try {
      await db.query("CREATE TABLE notes (id SERIAL PRIMARY KEY, body TEXT); INSERT INTO notes (body) SELECT repeat(md5(i::text), 40) FROM generate_series(1, 20000) i")
      const writer = (async () => { while (!stop) { await db.query("INSERT INTO notes (body) VALUES ('written while the backup runs')"); during++; await new Promise(r => setTimeout(r, 2)) } })()
      try { await run(process.execPath, ['scripts/backup.mjs', dir], { env: { ...process.env, DATABASE_URL: fresh } }) } finally { stop = true; await writer }
    } finally { await db.end() }
    expect(during).toBeGreaterThan(5)
    const dump = path.join(dir, fs.readdirSync(dir).find(f => f.endsWith('.dump'))!)
    const { stdout } = await run(process.execPath, ['scripts/restore-drill.mjs', dump], { env: { ...process.env, ADMIN_DATABASE_URL: BASE } })
    expect(stdout).toContain('Restore drill passed.')
  }, 60_000)
})
