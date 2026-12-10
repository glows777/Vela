import { expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tempDir } from '../../../../../test/support/vela.ts'
import { openDatabase } from '../../../src/db/index.ts'
import { INITIAL_SCHEMA_SQL, SCHEMA_VERSION } from '../../../src/db/schema.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'

function seedReleaseDatabase(path: string) {
  const raw = new DatabaseSync(path)
  raw.exec(INITIAL_SCHEMA_SQL)
  raw.exec(`
    PRAGMA user_version = 1;
    INSERT INTO schema_migrations VALUES (1, '001_initial', 'before');
    INSERT INTO projects (id,name,created_at,updated_at) VALUES ('project','Main','before','before');
    INSERT INTO sessions (id,project_id,location_json,created_at,updated_at)
      VALUES ('child','project','{"environment":"local","cwd":"/old"}','before','before');
    INSERT INTO vela_messages (id,session_id,seq,kind,content_json,created_at)
      VALUES ('msg','child',1,'message','{"content":"saved"}','before');
    INSERT INTO trusted_paths VALUES ('/old',1,'before');
    INSERT INTO oauth_registrations (provider,client_id,updated_at) VALUES ('custom','registered','before');
    INSERT INTO runs (id,session_id,trigger,status,started_at,updated_at) VALUES ('run','child','user','waiting_human','before','before');
    INSERT INTO approvals (id,session_id,run_id,tool_name,summary,created_at) VALUES ('approval','child','run','bash','pending','before');
    INSERT INTO subscriptions (id,source,event_key,session_id,created_at) VALUES ('sub','github','feed','child','before');
    INSERT INTO blobs (id,direction,filename,size_bytes,sha256,storage_path,created_at) VALUES ('blob','inbound','note',1,'hash','old-file','before');
  `)
  raw.close()
}

test('v0.10.x sessions survive a schema 2 upgrade and repeated opens', () => {
  const dir = tempDir('vela-upgrade-worktrees-')
  const path = join(dir.path, 'vela.db')
  try {
    seedReleaseDatabase(path)
    expect(() => openDatabase({ path, readonly: true })).toThrow(/read-only/)
    for (let attempt = 0; attempt < 2; attempt++) {
      const db = openDatabase({ path })
      try {
        expect(db.schemaVersion).toBe(SCHEMA_VERSION)
        expect(
          db.get('SELECT location_json,worktree_id FROM sessions'),
        ).toEqual({
          location_json: '{"environment":"local","cwd":"/old"}',
          worktree_id: null,
        })
        expect(
          db.get('SELECT content_json FROM vela_messages')?.content_json,
        ).toBe('{"content":"saved"}')
        expect(db.get('SELECT trusted FROM trusted_paths')?.trusted).toBe(1)
        expect(db.get('SELECT id,status FROM approvals')).toEqual({
          id: 'approval',
          status: 'pending',
        })
        expect(db.get('SELECT event_key FROM subscriptions')?.event_key).toBe(
          'feed',
        )
        expect(db.get('SELECT storage_path FROM blobs')?.storage_path).toBe(
          'old-file',
        )
        expect(db.all('SELECT * FROM worktrees')).toEqual([])
        const fresh = openDatabase({ path: ':memory:' })
        try {
          const schema = 'SELECT name,sql FROM sqlite_schema ORDER BY name'
          expect(db.all(schema)).toEqual(fresh.all(schema))
        } finally {
          fresh.close()
        }
        db.transaction(() => {
          db.run(`INSERT INTO worktrees (id,project_id,repo_root,environment,path,branch,base_ref,status,created_at,updated_at)
            VALUES ('w','project','/old','local','/wt','branch','main','active','now','now')`)
          db.run("UPDATE sessions SET worktree_id='w'")
          db.run("DELETE FROM worktrees WHERE id='w'")
          expect(
            db.get('SELECT worktree_id FROM sessions')?.worktree_id,
          ).toBeNull()
        })
        expect(db.all('PRAGMA foreign_key_check')).toEqual([])
      } finally {
        db.close()
      }
    }
  } finally {
    dir.cleanup()
  }
})

test('ephemeral sessions read owner trust and OAuth before the writable v1 upgrade', async () => {
  const dir = tempDir('vela-owner-v1-')
  const path = join(dir.path, 'vela.db')
  try {
    seedReleaseDatabase(path)
    const runtime = createRuntime({
      agentDir: dir.path,
      ephemeralSessions: true,
    })
    try {
      expect(await runtime.trust.check('/old')).toBe(true)
      expect((await runtime.oauthRegistrations.get('custom'))?.clientId).toBe(
        'registered',
      )
    } finally {
      await runtime.dispose()
    }
    const raw = new DatabaseSync(path, { readOnly: true })
    try {
      expect(raw.prepare('PRAGMA user_version').get()?.user_version).toBe(1)
    } finally {
      raw.close()
    }
  } finally {
    dir.cleanup()
  }
})

test('a failed backup rename cleans up staging and leaves v1 intact', () => {
  const dir = tempDir('vela-upgrade-backup-')
  // The source and WAL names fit, but the timestamped backup exceeds NAME_MAX.
  const filename = `${'x'.repeat(230)}.db`
  const path = join(dir.path, filename)
  try {
    seedReleaseDatabase(path)
    expect(() => openDatabase({ path })).toThrow(
      /rename.*ENAMETOOLONG|ENAMETOOLONG.*rename/i,
    )
    const raw = new DatabaseSync(path, { readOnly: true })
    try {
      expect(raw.prepare('PRAGMA user_version').get()?.user_version).toBe(1)
    } finally {
      raw.close()
    }
    expect(
      readdirSync(dir.path).filter(
        (name) =>
          ![filename, `${filename}-wal`, `${filename}-shm`].includes(name),
      ),
    ).toEqual([])
  } finally {
    dir.cleanup()
  }
})

test('an interrupted worktree migration leaves v1 intact', () => {
  const dir = tempDir('vela-upgrade-rollback-')
  const path = join(dir.path, 'vela.db')
  try {
    seedReleaseDatabase(path)
    const raw = new DatabaseSync(path)
    try {
      raw.exec(`CREATE TRIGGER fail_v2 BEFORE INSERT ON schema_migrations WHEN NEW.version=2
        BEGIN SELECT RAISE(ABORT,'migration interrupted'); END`)
      expect(() => openDatabase({ path })).toThrow('migration interrupted')
      expect(raw.prepare('PRAGMA user_version').get()?.user_version).toBe(1)
      expect(
        raw
          .prepare("SELECT name FROM sqlite_schema WHERE name='worktrees'")
          .get(),
      ).toBeFalsy()
      expect(
        raw
          .prepare(
            "SELECT name FROM pragma_table_info('sessions') WHERE name='worktree_id'",
          )
          .get(),
      ).toBeFalsy()
    } finally {
      raw.close()
    }
  } finally {
    dir.cleanup()
  }
})

test('upgrading a CLI project preserves workspace history and session timers, leaving explicit and channel projects alone', () => {
  const dir = tempDir('vela-legacy-cli-')
  const dbPath = join(dir.path, 'vela.db')
  const db = new DatabaseSync(dbPath)
  db.exec(INITIAL_SCHEMA_SQL)
  db.exec(`
    PRAGMA user_version = 1;
    INSERT INTO projects (id,name,cwd,config_json,created_at,updated_at) VALUES
      ('implicit','CLI','/folder','{"cliImplicit":true}','1','1'),
      ('explicit','Project','/folder',NULL,'1','1'),
      ('bound','Group','/folder','{"cliImplicit":true}','1','1');
    INSERT INTO sessions (id,project_id,kind,location_json,created_at,updated_at) VALUES
      ('cli','implicit','chat','{"environment":"local","cwd":"/folder"}','1','1'),
      ('project-thread','explicit','chat',NULL,'1','1'), ('group','bound','chat',NULL,'1','1');
    INSERT INTO channel_bindings(id,channel,external_id,kind,project_id,session_id,created_at,updated_at)
      VALUES ('binding','lark','group','group','bound','group','1','1');
    INSERT INTO timers(id,kind,project_id,session_id,message,schedule_json,created_at,updated_at)
      VALUES ('timer','followup','implicit','cli','Remember','{}','1','1');
    INSERT INTO vela_messages(session_id,id,seq,kind,role,content_json,created_at)
      VALUES ('cli','message',1,'message','user','{"content":"Keep this"}','1');
  `)
  db.close()
  const reopened = openDatabase({ path: dbPath })
  try {
    expect(
      reopened.get(
        "SELECT project_id,location_json FROM sessions WHERE id='cli'",
      ),
    ).toEqual({
      project_id: null,
      location_json: '{"environment":"local","cwd":"/folder"}',
    })
    expect(
      reopened.get(
        "SELECT content_json FROM vela_messages WHERE session_id='cli'",
      )?.content_json,
    ).toContain('Keep this')
    expect(
      reopened.get("SELECT project_id FROM timers WHERE id='timer'")
        ?.project_id,
    ).toBeNull()
    expect(
      reopened.get("SELECT project_id FROM sessions WHERE id='project-thread'")
        ?.project_id,
    ).toBe('explicit')
    expect(
      reopened.get("SELECT project_id FROM sessions WHERE id='group'")
        ?.project_id,
    ).toBe('bound')
    expect(
      reopened.get("SELECT archived FROM projects WHERE id='implicit'")
        ?.archived,
    ).toBe(1)
  } finally {
    reopened.close()
    dir.cleanup()
  }
})
