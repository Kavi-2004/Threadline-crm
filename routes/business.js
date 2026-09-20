const db = require('../db');

async function getMe(businessId) {
  const b = await db.get('SELECT id, name, reply_template, followup_days, followup_schedule, staff_list, created_at, auto_reply_enabled, whatsapp_number FROM businesses WHERE id = ?', [businessId]);
  if (!b) return { status: 404, json: { error: 'Business not found' } };
  return {
    status: 200,
    json: {
      ...b,
      auto_reply_enabled: b.auto_reply_enabled === 1 || b.auto_reply_enabled === true,
      whatsapp_number: b.whatsapp_number || null,
      followup_days: b.followup_days || 6,
      followup_schedule: (() => {
        try { return JSON.parse(b.followup_schedule || '[]'); } catch(e) { return []; }
      })(),
      staff_list: JSON.parse(b.staff_list || '[]'),
    },
  };
}

async function updateMe(businessId, body) {
  const { name, replyTemplate, staffList, followupSchedule, autoReplyEnabled, whatsappNumber } = body;

  const b = await db.get('SELECT * FROM businesses WHERE id = ?', [businessId]);
  if (!b) return { status: 404, json: { error: 'Business not found' } };

  const newName = name !== undefined ? name : b.name;
  const newTemplate = replyTemplate !== undefined ? replyTemplate : b.reply_template;
  const newStaff = staffList !== undefined ? JSON.stringify(staffList) : b.staff_list;
  let scheduleJson = b.followup_schedule || '[]';
  if (followupSchedule !== undefined) {
    // validate
    if (!Array.isArray(followupSchedule)) throw new Error('followupSchedule must be an array');
    if (followupSchedule.length > 6) throw new Error('Maximum 6 follow-up periods allowed');
    // coerce numbers
    const cleaned = followupSchedule.map(x => Number(x)).map(n => (Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0));
    scheduleJson = JSON.stringify(cleaned);
  }

  await db.run(
    'UPDATE businesses SET name = ?, reply_template = ?, followup_days = ?, followup_schedule = ?, staff_list = ?, auto_reply_enabled = ?, whatsapp_number = ? WHERE id = ?',
    [newName, newTemplate, (Array.isArray(JSON.parse(scheduleJson)) ? JSON.parse(scheduleJson).length : 6), scheduleJson, newStaff, autoReplyEnabled === undefined ? (b.auto_reply_enabled === 1 ? 1 : 0) : (autoReplyEnabled ? 1 : 0), whatsappNumber !== undefined ? whatsappNumber : b.whatsapp_number, businessId]
  );

  return getMe(businessId);
}

module.exports = { getMe, updateMe };