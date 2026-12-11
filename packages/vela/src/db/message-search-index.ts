import { worktreePrefix } from '../shared/managed-worktree-message.ts'
import { activeBranch } from './active-branch.ts'
import type { MigrationDatabase } from './migration-database.ts'

// Keep this view usable by both SQLite engines, including writers outside the SDK.
// Match legacyWorktreeDisplay's provenance check before replacing only the leading
// text part. The remaining parts are filtered with the same allowlist as history.
// Each materialized CTE holds a single candidate message. Without these fences,
// SQLite duplicates nested JSON expressions in every trigger it prepares.
const visibleRows = `
  CREATE VIEW vela_search_visible AS
  SELECT m.session_id,m.id,(
    WITH metadata AS MATERIALIZED (
      SELECT CASE WHEN json_valid(m.details_json) THEN m.details_json END AS details
    ), fields AS MATERIALIZED (
      SELECT m.kind, m.role, m.content_json AS payload,
        CASE WHEN json_type(details,'$.dreamHumanText')='text'
          THEN json_extract(details,'$.dreamHumanText') END AS recorded_human,
        CASE json_type(m.content_json, '$.content')
          WHEN 'text' THEN json_extract(m.content_json, '$.content')
          WHEN 'array' THEN CASE WHEN json_extract(m.content_json, '$.content[0].type')='text'
            THEN json_extract(m.content_json, '$.content[0].text') END
        END AS first_text,
        CASE WHEN json_type(details, '$.inboxEventIds')='array'
          AND json_type(details, '$.managedWorktreeModelText') IS NOT 'text'
          AND json_type(details, '$.dreamHumanText')='text'
          THEN json_extract(details, '$.dreamHumanText') END AS human,
        (m.role='user' AND json_type(details, '$.inboxEventIds')='array'
          AND json_type(details, '$.managedWorktreeModelText') IS NOT 'text') AS legacy
      FROM metadata
    ), headers AS MATERIALIZED (
      SELECT *, CASE WHEN instr(first_text,char(10,10))>0 THEN
        substr(first_text,1,instr(first_text,char(10,10))-1) ELSE first_text END AS header,
        CASE WHEN instr(first_text,char(10,10))>0 THEN
        substr(first_text,instr(first_text,char(10,10))+2) ELSE '' END AS body
      FROM fields
    ), normalized AS MATERIALIZED (
      SELECT *, CASE WHEN legacy AND instr(header,'${worktreePrefix}')=1
        AND NOT COALESCE(instr(human,header)=1 AND instr(first_text,human)=1 AND instr(body,human)<>1,0)
        THEN CASE WHEN json_valid(substr(header,length('${worktreePrefix}')+1)) THEN
          CASE WHEN ${['worktreeId', 'cwd', 'branch', 'status']
            .map(
              (k) =>
                `json_type(substr(header,length('${worktreePrefix}')+1),'$.${k}')='text'`,
            )
            .join(' AND ')}
          THEN coalesce(human,body) END END END AS display_first FROM headers
    ), extracted AS MATERIALIZED (
      SELECT role,recorded_human, CASE
        WHEN kind='bash_execution' THEN json_extract(payload,'$.command')
        WHEN kind='branch_summary' THEN json_extract(payload,'$.summary')
        WHEN json_type(payload,'$.content')='text' THEN coalesce(display_first,first_text)
        WHEN json_type(payload,'$.content')='array' THEN (
          SELECT group_concat(part_text,char(10)) FROM (
            SELECT CASE WHEN part.key=0 THEN coalesce(display_first,json_extract(part.value,'$.text'))
              ELSE json_extract(part.value,'$.text') END AS part_text
            FROM json_each(payload,'$.content') part WHERE CASE WHEN part.type='object'
              THEN json_extract(part.value,'$.type')='text' AND json_type(part.value,'$.text')='text' END
            ORDER BY part.key)
        ) END AS text FROM normalized)
    SELECT CASE WHEN role='user' AND trim(recorded_human)<>'' AND
      (instr(text,'${worktreePrefix}')=1 OR instr(text,'[Background note] ')=1
        OR instr(text,char(10,10)||'[Background note] ')>0)
      THEN recorded_human ELSE text END FROM extracted) AS text
  FROM vela_messages m WHERE (m.kind='message' AND m.role IN ('user','assistant'))
    OR m.kind IN ('bash_execution','branch_summary');
`

// Filter by the indexed message key before extracting text. Materializing the
// selected rows keeps SQLite from inlining the projection again for each check.
function visibleText(rows: string) {
  return `projected AS MATERIALIZED (${rows})
    SELECT session_id,id,text FROM projected WHERE typeof(text)='text' AND text<>''`
}

function visibleBranch(session: string) {
  return `${activeBranch(session)}, ${visibleText(`SELECT v.session_id,v.id,v.text FROM branch
    JOIN vela_search_visible v ON v.session_id=${session} AND v.id=branch.id`)}`
}

function rebuild(session: string) {
  return `DELETE FROM vela_search_documents WHERE session_id=${session};
    INSERT INTO vela_search_documents(session_id,message_id,text) ${visibleBranch(session)};`
}

function insertOne(session: string, id: string) {
  return `INSERT INTO vela_search_documents(session_id,message_id,text)
    WITH ${visibleText(`SELECT session_id,id,text FROM vela_search_visible
      WHERE session_id=${session} AND id=${id}`)}
    ON CONFLICT(session_id,message_id) DO NOTHING;`
}

export function migrateMessageSearch(db: MigrationDatabase) {
  db.exec(visibleRows)
  db.exec(`
    CREATE TABLE vela_search_documents (
      key INTEGER PRIMARY KEY, session_id TEXT NOT NULL, message_id TEXT NOT NULL,
      text TEXT NOT NULL, UNIQUE(session_id,message_id),
      FOREIGN KEY(session_id,message_id) REFERENCES vela_messages(session_id,id) ON DELETE CASCADE);
    CREATE VIRTUAL TABLE vela_messages_fts USING fts5(
      text,content='vela_search_documents',content_rowid='key',tokenize='trigram');
    CREATE TRIGGER vela_search_add AFTER INSERT ON vela_search_documents BEGIN
      INSERT INTO vela_messages_fts(rowid,text) VALUES(new.key,new.text); END;
    CREATE TRIGGER vela_search_update AFTER UPDATE OF key,text ON vela_search_documents BEGIN
      INSERT INTO vela_messages_fts(vela_messages_fts,rowid,text) VALUES('delete',old.key,old.text);
      INSERT INTO vela_messages_fts(rowid,text) VALUES(new.key,new.text); END;
    CREATE TRIGGER vela_search_remove AFTER DELETE ON vela_search_documents BEGIN
      INSERT INTO vela_messages_fts(vela_messages_fts,rowid,text) VALUES('delete',old.key,old.text); END;

    CREATE TRIGGER vela_search_append AFTER UPDATE OF leaf_message_id ON sessions
      WHEN new.leaf_message_id IS NOT old.leaf_message_id AND EXISTS(
        SELECT 1 FROM vela_messages WHERE session_id=new.id AND id=new.leaf_message_id
          AND parent_id IS old.leaf_message_id)
      BEGIN ${insertOne('new.id', 'new.leaf_message_id')} END;
    CREATE TRIGGER vela_search_switch AFTER UPDATE OF leaf_message_id ON sessions
      WHEN new.leaf_message_id IS NOT old.leaf_message_id AND NOT EXISTS(
        SELECT 1 FROM vela_messages WHERE session_id=new.id AND id=new.leaf_message_id
          AND parent_id IS old.leaf_message_id)
      BEGIN ${rebuild('new.id')} END;

    -- The buffered / imported session can publish its leaf before inserting its messages.
    CREATE TRIGGER vela_search_buffer AFTER INSERT ON vela_messages
      WHEN new.id=(SELECT leaf_message_id FROM sessions WHERE id=new.session_id)
        OR EXISTS(SELECT 1 FROM vela_messages WHERE session_id=new.session_id AND parent_id=new.id)
      BEGIN ${rebuild('new.session_id')} END;

    CREATE TRIGGER vela_search_edit AFTER UPDATE OF content_json,kind,role,details_json ON vela_messages
      WHEN (new.content_json IS NOT old.content_json OR new.kind IS NOT old.kind OR new.role IS NOT old.role
        OR (new.role='user' AND new.details_json IS NOT old.details_json))
      AND EXISTS(${activeBranch('new.session_id')} SELECT 1 FROM branch WHERE id=new.id)
      BEGIN DELETE FROM vela_search_documents WHERE session_id=new.session_id AND message_id=new.id;
        ${insertOne('new.session_id', 'new.id')} END;
    CREATE TRIGGER vela_search_reparent AFTER UPDATE OF parent_id ON vela_messages
      WHEN old.parent_id IS NOT new.parent_id BEGIN ${rebuild('new.session_id')} END;
    CREATE TRIGGER vela_search_prune AFTER DELETE ON vela_messages
      WHEN EXISTS(SELECT 1 FROM sessions WHERE id=old.session_id)
      BEGIN ${rebuild('old.session_id')} END;
  `)
  let last: string | null = null
  for (;;) {
    const row: { id: string } | undefined = db.get(
      last === null
        ? 'SELECT id FROM sessions ORDER BY id LIMIT 1'
        : 'SELECT id FROM sessions WHERE id>? ORDER BY id LIMIT 1',
      ...(last === null ? [] : [last]),
    )
    if (!row) break
    const session: string = row.id
    db.run(
      `INSERT INTO vela_search_documents(session_id,message_id,text) ${visibleBranch('?')}`,
      session,
      session,
      session,
    )
    const mismatch = db.get(
      `SELECT 1 FROM (${visibleBranch('?')} EXCEPT
      SELECT session_id,message_id,text FROM vela_search_documents WHERE session_id=?) LIMIT 1`,
      session,
      session,
      session,
      session,
    )
    if (mismatch) throw Error(`Search backfill failed for session ${session}`)
    last = session
  }
  db.exec(
    "INSERT INTO vela_messages_fts(vela_messages_fts,rank) VALUES('integrity-check',1)",
  )
}
