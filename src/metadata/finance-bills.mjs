// Read the existing obligation and its evidence in one SQLite statement.
// The Cash Plan stores references to these records while the bill owner keeps
// the amount, due date and payment state authoritative.
const billsQuery = `SELECT l.loop_id, l.topic_id, t.name AS topic_name, l.title, l.revision, l.state,
  l.payment_state, l.amount_minor, l.currency, l.due_at, l.attention_json,
  (SELECT json_extract(o.facts_json, '$.dueDate') FROM open_loop_evidence e JOIN source_observations o USING (observation_id)
    WHERE e.loop_id = l.loop_id AND json_type(o.facts_json, '$.dueDate') = 'text'
    AND json_type(o.facts_json, '$.dueTimeZone') = 'text'
    ORDER BY e.linked_at DESC, e.observation_id DESC LIMIT 1) AS due_date,
  evidence.observation_id, evidence.facts_json
  FROM open_loops l JOIN topics t ON t.topic_id = l.topic_id
  LEFT JOIN source_observations evidence ON evidence.observation_id = (
    SELECT o.observation_id FROM open_loop_evidence e JOIN source_observations o USING (observation_id)
    WHERE e.loop_id = l.loop_id AND o.observation_type IN ('bill', 'payment-request') AND o.historical_baseline = 0
    ORDER BY e.linked_at DESC, e.observation_id DESC LIMIT 1
  )
  WHERE l.loop_kind = 'payment' AND t.lifecycle = 'active' AND t.para_category <> 'archive'`;

export const maxFinanceBillLinks = 100;

export function localFinanceDate(instant, timeZone) {
  if (!instant || !Number.isFinite(Date.parse(instant))) return null;
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date(instant)).map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  } catch { return null; }
}

function project(row, timeZone) {
  if (!row) return null;
  const attention = JSON.parse(row.attention_json);
  const evidence = row.facts_json ? JSON.parse(row.facts_json) : null;
  const dueOn = row.due_at ? localFinanceDate(row.due_at, timeZone) : row.due_date;
  const cents = row.currency === 'AUD' && Number.isSafeInteger(row.amount_minor) && row.amount_minor > 0 ? row.amount_minor : null;
  let status = 'available';
  if (['paid', 'cancelled'].includes(row.payment_state) || ['resolved', 'cancelled'].includes(row.state)) status = 'closed';
  else if (row.state !== 'confirmed' || row.payment_state !== 'unpaid' || attention.pendingClarificationId) status = 'review';
  else if (!attention.currentEvidence || !evidence || evidence.sourceAvailable === false || evidence.availability === 'unavailable') status = 'missing-evidence';
  else if (cents === null || dueOn === null) status = 'missing-terms';
  return { id: row.loop_id, topicId: row.topic_id, topicName: row.topic_name, title: row.title, revision: row.revision,
    status, dueOn, cents, observationId: row.observation_id };
}

export function readFinanceBill(db, id, timeZone) {
  return project(db.prepare(`${billsQuery} AND l.loop_id = ?`).get(id), timeZone);
}

export function listFinanceBills(db, linkedIds, timeZone) {
  const rows = db.prepare(`${billsQuery} AND l.state NOT IN ('resolved', 'cancelled')
    ORDER BY CASE WHEN l.state = 'confirmed' AND l.payment_state = 'unpaid' THEN 0 ELSE 1 END,
      COALESCE(l.due_at, due_date, '9999'), l.loop_id LIMIT ?`).all(maxFinanceBillLinks + 1);
  const bills = new Map(rows.slice(0, maxFinanceBillLinks).map(row => [row.loop_id, project(row, timeZone)]));
  for (const id of linkedIds) {
    if (!bills.has(id)) {
      const selected = readFinanceBill(db, id, timeZone);
      if (selected) bills.set(id, selected);
    }
  }
  return { bills: [...bills.values()], truncated: rows.length > maxFinanceBillLinks };
}
