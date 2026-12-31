import { LEGACY_WORKTREE_PREFIX } from '../shared/messages.ts'
import type { MigrationDatabase } from './migration-database.ts'

// Keep this view usable by both SQLite engines, including writers outside the SDK.
// Used by CLI `/fork` (`branchInfo()`) and `sessions.activity` to project visible
// user/assistant/bash/branch_summary text while stripping legacy managed worktree headers.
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
      SELECT *, CASE WHEN legacy AND instr(header,'${LEGACY_WORKTREE_PREFIX}')=1
        AND NOT COALESCE(instr(human,header)=1 AND instr(first_text,human)=1 AND instr(body,human)<>1,0)
        THEN CASE WHEN json_valid(substr(header,length('${LEGACY_WORKTREE_PREFIX}')+1)) THEN
          CASE WHEN ${['worktreeId', 'cwd', 'branch', 'status']
            .map(
              (k) =>
                `json_type(substr(header,length('${LEGACY_WORKTREE_PREFIX}')+1),'$.${k}')='text'`,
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
      (instr(text,'${LEGACY_WORKTREE_PREFIX}')=1 OR instr(text,'[Background note] ')=1
        OR instr(text,char(10,10)||'[Background note] ')>0)
      THEN recorded_human ELSE text END FROM extracted) AS text
  FROM vela_messages m WHERE (m.kind='message' AND m.role IN ('user','assistant'))
    OR m.kind IN ('bash_execution','branch_summary');
`

export function migrateMessageSearch(db: MigrationDatabase) {
  db.exec(visibleRows)
}
