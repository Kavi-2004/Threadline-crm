// routes/leads.js
const crypto = require('node:crypto');
const db = require('../db');

const MAX_FOLLOWUPS = 6;
const DEFAULT_FOLLOWUP_SEQUENCE = [0, 1, 3, 6, 13, 29];

async function listLeads(businessId) {
  const leads = await db.all('SELECT * FROM leads WHERE business_id = ? ORDER BY captured_at DESC', [businessId]);
  return { status: 200, json: leads };
}

async function getLead(businessId, leadId) {
  const lead = await db.get('SELECT * FROM leads WHERE id = ? AND business_id = ?', [leadId, businessId]);
  if (!lead) return { status: 404, json: { error: 'Lead not found' } };
  const history = await db.all('SELECT * FROM history WHERE lead_id = ? ORDER BY created_at DESC', [leadId]);
  return { status: 200, json: { ...lead, history } };
}

// --- Duplicate prevention ---
function normalizePhone(phone) {
  const digits = (phone || '').replace(/\D/g, '');
  return digits;
}

function formatPhoneInput(phone) {
  if (!phone) return '';
  let cleaned = phone.toString().trim();
  if (cleaned.startsWith('+0')) {
    cleaned = '+94' + cleaned.substring(2);
  } else if (cleaned.startsWith('0')) {
    cleaned = '+94' + cleaned.substring(1);
  } else if (!cleaned.startsWith('+')) {
    cleaned = '+94' + cleaned;
  }
  return cleaned;
}

async function findDuplicate(businessId, phone) {
  const norm = normalizePhone(phone);
  if (!norm) return null;
  const candidates = await db.all('SELECT * FROM leads WHERE business_id = ? AND phone IS NOT NULL', [businessId]);
  return candidates.find(l => normalizePhone(l.phone) === norm) || null;
}

function getFollowupDateFromStage(baseIsoString, stageIndex, schedule) {
  const seq = Array.isArray(schedule) && schedule.length > 0 ? schedule : DEFAULT_FOLLOWUP_SEQUENCE;
  const safeIndex = Math.max(0, Math.min(stageIndex, seq.length - 1));
  const offsetDays = seq[safeIndex];
  return addDays(baseIsoString, offsetDays);
}

async function calculateNextFollowup(businessId, baseIsoString, currentFollowupCount = 0) {
  const b = await db.get('SELECT followup_schedule FROM businesses WHERE id = ?', [businessId]);
  let schedule = null;
  try { schedule = b && b.followup_schedule ? JSON.parse(b.followup_schedule) : null; } catch (e) { schedule = null; }
  const stageIndex = Math.max(0, Math.min(currentFollowupCount, (Array.isArray(schedule) ? schedule.length : DEFAULT_FOLLOWUP_SEQUENCE.length) - 1));
  return getFollowupDateFromStage(baseIsoString, stageIndex, schedule);
}

async function createLead(businessId, body) {
  const { name, channel, lastMessage, assignedStaff, email, notes, status } = body;
  let { phone } = body;
  if (!name || !phone) return { status: 400, json: { error: 'name and phone are required' } };

  phone = formatPhoneInput(phone);

  const existing = await findDuplicate(businessId, phone);
  if (existing) {
    const existingResult = await getLead(businessId, existing.id);
    return { status: 200, json: { ...existingResult.json, duplicate: true } };
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  
  let nextFollowup = null;
  const leadStatus = status || 'New';
  if (leadStatus !== 'Interested' && leadStatus !== 'Won' && leadStatus !== 'Not Interested') {
    nextFollowup = now;
  }
  const interestedAt = leadStatus === 'Interested' ? now : null;
  const notAnsweredAt = leadStatus === 'Not Answered' ? now : null;

  await db.run(
    `INSERT INTO leads (id, business_id, name, phone, channel, status, last_message, assigned_staff, email, notes, interested_at, not_answered_at, captured_at, next_followup_at, follow_up_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    [id, businessId, name, phone, channel || 'manual', leadStatus, lastMessage || null, assignedStaff || null, email || null, notes || null, interestedAt, notAnsweredAt, now, nextFollowup]
  );

  await db.run('UPDATE leads SET requires_call = ? WHERE id = ?', [1, id]);

  await addHistory(id, 'system', 'system', 'Lead saved to CRM', channel ? `Captured automatically from ${channel}` : 'Added manually');
  const created = await getLead(businessId, id);
  return { status: 201, json: created.json };
}

async function importLeads(businessId, rows) {
  if (!Array.isArray(rows)) return { status: 400, json: { error: 'rows must be an array' } };
  
  let imported = 0, skippedDuplicate = 0, skippedInvalid = 0;
  const importedNames = [];

  for (const row of rows) {
    const name = (row.name || '').toString().trim();
    let phone = (row.phone || '').toString().trim();
    if (!name || !phone) { skippedInvalid++; continue; }

    phone = formatPhoneInput(phone);

    if (await findDuplicate(businessId, phone)) { skippedDuplicate++; continue; }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const nextFollowup = await calculateNextFollowup(businessId, now);

    await db.run(
      `INSERT INTO leads (id, business_id, name, phone, channel, status, last_message, email, notes, captured_at, next_followup_at, follow_up_count)
       VALUES (?, ?, ?, ?, 'import', 'New', NULL, ?, ?, ?, ?, 0)`,
      [id, businessId, name, phone, row.email || null, row.notes || null, now, nextFollowup]
    );
    await addHistory(id, 'system', 'system', 'Lead saved to CRM', 'Imported from Excel file');
    imported++;
    importedNames.push(name);
  }

  return { status: 200, json: { imported, skippedDuplicate, skippedInvalid, importedNames } };
}

async function updateLead(businessId, leadId, body) {
  const lead = await db.get('SELECT * FROM leads WHERE id = ? AND business_id = ?', [leadId, businessId]);
  if (!lead) return { status: 404, json: { error: 'Lead not found' } };

  const { status, nextFollowupAt, assignedStaff, email, notes, lastContactedAt } = body;
  const now = new Date().toISOString();
  
  if (status && status !== lead.status) {
    await db.run('UPDATE leads SET status = ? WHERE id = ?', [status, leadId]);
    await addHistory(leadId, 'status', 'system', 'Status changed', `${lead.status} → ${status}`);
    
    if (status === 'Won' || status === 'Lost') {
      const updates = ['next_followup_at = NULL'];
      const params = [];
      if (status === 'Interested') {
        updates.push('interested_at = ?');
        params.push(now);
      }
      if (status === 'Not Answered') {
        updates.push('not_answered_at = ?');
        params.push(now);
      }
      await db.run(`UPDATE leads SET ${updates.join(', ')} WHERE id = ?`, [...params, leadId]);
    } else if (status === 'Busy' || status === 'Not Answered' || status === 'Interested' || status === 'Qualified' || status === 'Not Interested') {
      const currentStage = Number(lead.follow_up_count || 0);
      const b = await db.get('SELECT followup_schedule FROM businesses WHERE id = ?', [businessId]);
      let schedule = null;
      try { schedule = b && b.followup_schedule ? JSON.parse(b.followup_schedule) : null; } catch (e) { schedule = null; }
      const seqLen = Array.isArray(schedule) && schedule.length > 0 ? schedule.length : DEFAULT_FOLLOWUP_SEQUENCE.length;
      const nextStage = Math.min(currentStage + 1, seqLen - 1);
      const next = getFollowupDateFromStage(now, nextStage, schedule);
      
      const updates = ['follow_up_count = ?', 'next_followup_at = ?'];
      const params = [nextStage, next];

      if (status === 'Interested') {
        updates.push('interested_at = ?');
        params.push(now);
      } else if (lead.status === 'Interested') {
        updates.push('interested_at = NULL');
      }

      if (status === 'Not Answered') {
        updates.push('not_answered_at = ?');
        params.push(now);
      } else if (lead.status === 'Not Answered') {
        updates.push('not_answered_at = NULL');
      }

      await db.run(`UPDATE leads SET ${updates.join(', ')} WHERE id = ?`, [...params, leadId]);
      await addHistory(leadId, 'system', 'system', `Lead marked ${status}`, `Follow-up stage ${nextStage + 1} scheduled for ${next}`);
    }
  }
  
  if (nextFollowupAt !== undefined) {
    await db.run('UPDATE leads SET next_followup_at = ? WHERE id = ?', [nextFollowupAt, leadId]);
    if (nextFollowupAt) {
      await addHistory(leadId, 'system', 'system', 'Follow-up reminder set', `Rescheduled to ${nextFollowupAt}`);
    } else {
      await addHistory(leadId, 'system', 'system', 'Follow-up cleared', 'Lead removed from the active pending list');
    }
  }

  if (lastContactedAt !== undefined) {
    await db.run('UPDATE leads SET last_contacted_at = ? WHERE id = ?', [lastContactedAt || now, leadId]);
  }
  
  if (assignedStaff !== undefined && assignedStaff !== lead.assigned_staff) {
    await db.run('UPDATE leads SET assigned_staff = ? WHERE id = ?', [assignedStaff || null, leadId]);
    await addHistory(leadId, 'system', 'system', 'Assigned staff changed', `${lead.assigned_staff || 'Unassigned'} → ${assignedStaff || 'Unassigned'}`);
  }
  
  if (email !== undefined) await db.run('UPDATE leads SET email = ? WHERE id = ?', [email || null, leadId]);
  if (notes !== undefined) await db.run('UPDATE leads SET notes = ? WHERE id = ?', [notes || null, leadId]);
  
  return getLead(businessId, leadId);
}

async function markContacted(businessId, leadId) {
  const lead = await db.get('SELECT * FROM leads WHERE id = ? AND business_id = ?', [leadId, businessId]);
  if (!lead) return { status: 404, json: { error: 'Lead not found' } };

  const now = new Date().toISOString();
  await db.run(
    'UPDATE leads SET next_followup_at = NULL, last_contacted_at = ?, requires_call = ?, last_followup_status = ? WHERE id = ? AND business_id = ?',
    [now, 0, 'Called', leadId, businessId]
  );
  await addHistory(leadId, 'call', 'call', 'Called', 'Marked as called and removed from the active pending list');

  return { status: 200, json: { success: true } };
}

async function bumpFollowup(businessId, leadId) {
  const lead = await db.get('SELECT * FROM leads WHERE id = ? AND business_id = ?', [leadId, businessId]);
  if (!lead) return null;
  const currentStage = Number(lead.follow_up_count || 0);
  const b = await db.get('SELECT followup_schedule FROM businesses WHERE id = ?', [businessId]);
  let schedule = null;
  try { schedule = b && b.followup_schedule ? JSON.parse(b.followup_schedule) : null; } catch (e) { schedule = null; }
  const seqLen = Array.isArray(schedule) && schedule.length > 0 ? schedule.length : DEFAULT_FOLLOWUP_SEQUENCE.length;
  const nextStage = Math.min(currentStage + 1, seqLen - 1);
  const now = new Date().toISOString();
  const next = getFollowupDateFromStage(now, nextStage, schedule);
  await db.run('UPDATE leads SET follow_up_count = ?, next_followup_at = ? WHERE id = ?', [nextStage, next, leadId]);
  return next;
}

async function getDashboard(businessId) {
  const todayPrefix = new Date().toISOString().slice(0, 10);
  const newTodayRow = await db.get(
    `SELECT COUNT(DISTINCT CASE WHEN phone IS NOT NULL THEN phone ELSE id END) AS n
     FROM leads WHERE business_id = ? AND captured_at LIKE ?`,
    [businessId, `${todayPrefix}%`]
  );

  const interestedRow = await db.get(
    `SELECT COUNT(*) AS n FROM leads WHERE business_id = ? AND status = 'Interested' AND interested_at LIKE ?`,
    [businessId, `${todayPrefix}%`]
  );

  const qualifiedRow = await db.get(
    `SELECT COUNT(*) AS n FROM leads WHERE business_id = ? AND status = 'Qualified'`,
    [businessId]
  );

  const notAnsweredRow = await db.get(
    `SELECT COUNT(*) AS n FROM leads WHERE business_id = ? AND status = 'Not Answered' AND not_answered_at LIKE ?`,
    [businessId, `${todayPrefix}%`]
  );
  const notInterestedRow = await db.get(
    `SELECT COUNT(*) AS n FROM leads WHERE business_id = ? AND status = 'Not Interested' AND captured_at LIKE ?`,
    [businessId, `${todayPrefix}%`]
  );

  const endOfToday = new Date();
  endOfToday.setHours(23, 59, 59, 999);
  const dueLeads = await db.all(
    `SELECT * FROM leads WHERE business_id = ? AND status NOT IN ('Won','Lost')
     AND next_followup_at IS NOT NULL AND last_contacted_at IS NULL AND next_followup_at <= ? ORDER BY next_followup_at ASC`,
    [businessId, endOfToday.toISOString()]
  );

  const sameDayFollowups = dueLeads.filter(l => l.next_followup_at && l.next_followup_at.slice(0, 10) === todayPrefix);

  const activeConvoRow = await db.get(
    `SELECT COUNT(*) AS n FROM leads WHERE business_id = ? AND status NOT IN ('Won','Lost')
     AND channel IN ('whatsapp','facebook','instagram')`,
    [businessId]
  );

  const contactedLeads = await db.all(
    `SELECT captured_at, last_contacted_at FROM leads WHERE business_id = ? AND last_contacted_at IS NOT NULL`,
    [businessId]
  );
  let avgResponseMinutes = null;
  if (contactedLeads.length > 0) {
    const totalMinutes = contactedLeads.reduce((sum, l) =>
      sum + (new Date(l.last_contacted_at).getTime() - new Date(l.captured_at).getTime()) / 60000, 0);
    avgResponseMinutes = Math.round(totalMinutes / contactedLeads.length);
  }

  return {
    status: 200,
    json: {
      newLeadsToday: Number(newTodayRow.n),
      interestedCount: Number(interestedRow.n),
      qualifiedCount: Number(qualifiedRow.n),
      notAnsweredCount: Number(notAnsweredRow.n),
      notInterestedCount: Number(notInterestedRow.n),
      followupSchedule: await getFollowupDays(businessId),
      followupDays: (await getFollowupDays(businessId)).length,
      dueForFollowupCount: dueLeads.length,
      dueForFollowup: dueLeads,
      sameDayFollowups: sameDayFollowups,
      maxFollowups: MAX_FOLLOWUPS,
      activeConversations: Number(activeConvoRow.n),
      avgResponseMinutes,
    },
  };
}

async function getFollowupDays(businessId) {
  const b = await db.get('SELECT followup_schedule, followup_days FROM businesses WHERE id = ?', [businessId]);
  if (!b) return DEFAULT_FOLLOWUP_SEQUENCE;
  try {
    const parsed = b.followup_schedule ? JSON.parse(b.followup_schedule) : null;
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
  } catch (e) {}
  if (b.followup_days) {
    const d = Number(b.followup_days) || DEFAULT_FOLLOWUP_SEQUENCE.length;
    return DEFAULT_FOLLOWUP_SEQUENCE.slice(0, d);
  }
  return DEFAULT_FOLLOWUP_SEQUENCE;
}

async function addHistoryEntry(businessId, leadId, body) {
  const lead = await db.get('SELECT * FROM leads WHERE id = ? AND business_id = ?', [leadId, businessId]);
  if (!lead) return { status: 404, json: { error: 'Lead not found' } };
  const { type, channel, label, detail } = body;
  if (!type || !label) return { status: 400, json: { error: 'type and label are required' } };
  await addHistory(leadId, type, channel || null, label, detail || '');
  return getLead(businessId, leadId);
}

async function listFollowups(businessId) {
  const leads = await db.all('SELECT * FROM leads WHERE business_id = ? ORDER BY next_followup_at ASC', [businessId]);
  const now = Date.now();
  const grouped = { overdue: [], today: [], upcoming: [] };
  for (const l of leads) {
    if (!l.next_followup_at) continue;
    const due = new Date(l.next_followup_at).getTime();
    const isToday = new Date(l.next_followup_at).toDateString() === new Date().toDateString();

    if (isToday) {
      grouped.today.push(l);
    } else if (due < now) {
      grouped.overdue.push(l);
    } else {
      grouped.upcoming.push(l);
    }
  }
  return { status: 200, json: grouped };
}

async function exportLeadsCsv(businessId) {
  const leads = await db.all('SELECT name, phone, channel, status, last_message, email, notes, captured_at FROM leads WHERE business_id = ? ORDER BY captured_at DESC', [businessId]);

  const headers = ['Name', 'Phone', 'Channel', 'Status', 'Last Message', 'Email', 'Notes', 'Captured At'];
  let csvRows = [headers.join(',')];

  for (const lead of leads) {
    const row = [
      `"${(lead.name || '').replace(/"/g, '""')}"`,
      `"${(lead.phone || '').replace(/"/g, '""')}"`,
      `"${lead.channel || ''}"`,
      `"${lead.status || ''}"`,
      `"${(lead.last_message || '').replace(/"/g, '""')}"`,
      `"${lead.email || ''}"`,
      `"${(lead.notes || '').replace(/"/g, '""')}"`,
      `"${lead.captured_at || ''}"`
    ];
    csvRows.push(row.join(','));
  }

  return {
    status: 200,
    headers: {
      'Content-Type': 'text/csv',
      'Content-Disposition': 'attachment; filename="leads_export.csv"'
    },
    body: csvRows.join('\n')
  };
}

async function addHistory(leadId, type, channel, label, detail) {
  const latest = await db.get('SELECT * FROM history WHERE lead_id = ? ORDER BY created_at DESC LIMIT 1', [leadId]);
  if (latest && latest.type === type && latest.channel === channel && latest.label === label && latest.detail === detail) {
    return;
  }

  await db.run(
    'INSERT INTO history (id, lead_id, type, channel, label, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [crypto.randomUUID(), leadId, type, channel, label, detail, new Date().toISOString()]
  );
}

function addDays(isoString, days) {
  return new Date(new Date(isoString).getTime() + days * 24 * 60 * 60 * 1000).toISOString();
}

module.exports = {
  listLeads, getLead, createLead, importLeads, updateLead, addHistoryEntry, listFollowups, addHistory,
  bumpFollowup, markContacted, getDashboard, getFollowupDays, findDuplicate, normalizePhone, exportLeadsCsv, MAX_FOLLOWUPS,
};