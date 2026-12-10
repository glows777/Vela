// UNION also terminates malformed historical cycles. Only IDs travel through the recursion.
export function activeBranch(session: string) {
  return `WITH RECURSIVE branch(id) AS (
    SELECT leaf_message_id FROM sessions WHERE id=${session} AND leaf_message_id IS NOT NULL
    UNION SELECT m.parent_id FROM vela_messages m JOIN branch b ON m.id=b.id
      WHERE m.session_id=${session} AND m.parent_id IS NOT NULL
  )`
}
