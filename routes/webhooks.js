// routes/webhooks.js
const crypto = require('node:crypto');
const db = require('../db');
const fs = require('node:fs');
const path = require('node:path');
const { addHistory, getFollowupDays, bumpFollowup, findDuplicate } = require('./leads');
const whatsappQr = require('../lib/whatsapp-qr');

const VERIFY_TOKEN = process.env.META_VERIFY_TOKEN || 'change-this-verify-token';

async function findBusinessId(channel, accountId) {
  const row = await db.get('SELECT business_id FROM channel_accounts WHERE channel = ? AND account_id = ?', [channel, accountId]);
  return row ? row.business_id : null;
}

function normalizeWhatsAppPhone(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;

  const localPart = raw.includes('@') ? raw.split('@')[0] : raw;
  let digits = localPart.replace(/\D/g, '');
  if (!digits) return null;

  // ශ්‍රී ලංකාවේ ජංගම දුරකථන අංක සඳහා නිවැරදි E.164 ආකෘතියට හැරවීම (අවසාන අංක වැරදි වීම වැළැක්වීමට)
  if (digits.startsWith('947') && digits.length === 12) {
    digits = digits.slice(0, 11);
  } else if (digits.startsWith('07') && digits.length === 10) {
    digits = `94${digits.slice(1)}`;
  } else if (digits.startsWith('7') && digits.length === 9) {
    digits = `94${digits}`;
  } else if (digits.startsWith('94') && digits.length > 11) {
    digits = digits.slice(0, 11);
  }

  return `+${digits}`;
}

function getRealWhatsAppPhone(change, msg, businessId) {
  // 1. Meta Webhook contacts / wa_id එකෙන් ලබාගැනීම
  if (change?.contacts?.[0]?.wa_id) {
    const waId = change.contacts[0].wa_id.replace(/\D/g, '');
    if (waId.length >= 9 && waId.length <= 15) return waId;
  }

  // 2. Direct message.from අගය පරීක්ෂාව
  if (msg?.from) {
    const cleanedFrom = msg.from.split('@')[0].replace(/\D/g, '');
    if (cleanedFrom.length >= 9 && cleanedFrom.length <= 15) return cleanedFrom;
  }

  // 3. Baileys remoteJid පරීක්ෂාව
  const remoteJid = msg?.key?.remoteJid || msg?.remoteJid || '';
  if (remoteJid.endsWith('@s.whatsapp.net')) {
    const phone = remoteJid.split('@')[0].replace(/\D/g, '');
    if (phone.length >= 9 && phone.length <= 15) return phone;
  }

  // 4. Baileys LID Mapping Folder එකෙන් Scan කර හොයාගැනීම
  const cleanId = remoteJid.replace('@lid', '').replace(/\D/g, '');
  if (cleanId && businessId) {
    const authFolder = path.join('./auth_info_baileys', businessId);
    try {
      if (fs.existsSync(authFolder)) {
        const files = fs.readdirSync(authFolder);
        const mappingFiles = files.filter(f => f.includes('lid') && f.endsWith('.json'));

        for (let mapFile of mappingFiles) {
          const filePath = path.join(authFolder, mapFile);
          try {
            const content = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
            for (let key in content) {
              const val = String(content[key] || '');
              if (key.includes(cleanId) || val.includes(cleanId)) {
                const target = key.includes(cleanId) ? val : key;
                const matchedPhone = target.split('@')[0].replace(/\D/g, '');
                if (matchedPhone.length >= 9 && matchedPhone.length <= 15) {
                  return matchedPhone;
                }
              }
            }
          } catch (e) {}
        }
      }
    } catch (e) {}
  }

  return null;
}

async function getOrCreateLead(businessId, channel, senderId, senderName, phone, messageText) {
  const basePhone = normalizeWhatsAppPhone(phone) || normalizeWhatsAppPhone(senderId);
  let resolvedPhone = basePhone;
  let mappingFileUsed = null;

  if (!resolvedPhone && senderId) {
    try {
      const maybe = await lookupPhoneFromLid(businessId, senderId);
      if (maybe && maybe.phone) {
        resolvedPhone = normalizeWhatsAppPhone(maybe.phone);
        mappingFileUsed = maybe.mappingFile || null;
      }
    } catch (e) {}
  }

  const finalPhone = resolvedPhone || null;

  // First try dedupe by normalized phone
  let lead = finalPhone ? await findDuplicate(businessId, finalPhone) : null;
  
  // Fallback to match by original senderId
  if (!lead && senderId) {
    const possible = await db.get('SELECT * FROM leads WHERE business_id = ? AND channel = ? AND sender_id = ?', [businessId, channel, senderId]);
    if (possible) lead = possible;
  }

  const now = new Date().toISOString();
  if (!lead) {
    const id = crypto.randomUUID();
    const daysOrSchedule = await getFollowupDays(businessId);
    let offsetDays = Array.isArray(daysOrSchedule) ? Number(daysOrSchedule[0] || 0) : Number(daysOrSchedule) || 6;
    const nextFollowup = new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000).toISOString();

    await db.run(
      `INSERT INTO leads (id, business_id, sender_id, name, phone, channel, status, last_message, captured_at, next_followup_at, requires_call, mapping_file, message_count)
       VALUES (?, ?, ?, ?, ?, ?, 'New', ?, ?, ?, ?, ?, ?)`,
      [id, businessId, senderId || null, senderName || 'Unknown contact', finalPhone, channel, messageText, now, nextFollowup, 1, mappingFileUsed || null, 1]
    );
    lead = await db.get('SELECT * FROM leads WHERE id = ?', [id]);
    const mappingNote = mappingFileUsed ? ` (mapped via ${mappingFileUsed})` : '';
    await addHistory(id, 'system', 'system', 'Lead saved to CRM', `Captured automatically from ${channel}${mappingNote}`);
    await addHistory(lead.id, 'message', channel, 'Inbound message', `"${messageText}"${mappingNote}`);
  } else {
    // Lead එක කලින් තිබුණා නම් සහ Phone එක අලුතින් Resolve වුණා නම් Update කරන්න
    if (!lead.phone && finalPhone) {
      await db.run('UPDATE leads SET phone = ? WHERE id = ?', [finalPhone, lead.id]);
    }

    await db.run('UPDATE leads SET message_count = COALESCE(message_count, 0) + 1 WHERE id = ?', [lead.id]);
    if (mappingFileUsed) {
      try {
        await db.run('UPDATE leads SET mapping_file = ? WHERE id = ? AND (mapping_file IS NULL OR mapping_file = "")', [mappingFileUsed, lead.id]);
      } catch (e) {}
    }

    const isSameMessage = lead.last_message === messageText;
    if (!isSameMessage) {
      await db.run('UPDATE leads SET last_message = ? WHERE id = ?', [messageText, lead.id]);
      await bumpFollowup(businessId, lead.id);
      lead = await db.get('SELECT * FROM leads WHERE id = ?', [lead.id]);
      const mappingNote = mappingFileUsed ? ` (mapped via ${mappingFileUsed})` : '';
      await addHistory(lead.id, 'message', channel, 'Inbound message', `"${messageText}"${mappingNote}`);
    } else {
      lead = await db.get('SELECT * FROM leads WHERE id = ?', [lead.id]);
    }
  }
  return lead;
}

async function lookupPhoneFromLid(businessId, senderId) {
  if (!businessId || !senderId) return null;
  try {
    const sessionsRoot = path.join(__dirname, '..', 'auth_info_baileys', String(businessId));
    if (!fs.existsSync(sessionsRoot)) return null;

    const files = fs.readdirSync(sessionsRoot);
    const key = String(senderId || '').split('@')[0].replace(/\D/g, '');

    for (const f of files) {
      if (!f.toLowerCase().includes('lid')) continue;
      const p = path.join(sessionsRoot, f);
      try {
        const text = fs.readFileSync(p, 'utf8');
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') {
          if (parsed[key]) return { phone: parsed[key], mappingFile: f };
          for (const [k, v] of Object.entries(parsed)) {
            if (String(v) === key || String(k) === key) {
              const resultPhone = String(v) === key ? k : v;
              return { phone: resultPhone, mappingFile: f };
            }
          }
        }
      } catch (e) {}
    }
  } catch (e) {}
  return null;
}

async function sendAutoReply(businessId, lead, channel, realSendFn) {
  const business = await db.get('SELECT * FROM businesses WHERE id = ?', [businessId]);
  if (business && (business.auto_reply_enabled === 0 || business.auto_reply_enabled === '0' || business.auto_reply_enabled === false)) {
    return;
  }
  const firstName = (lead.name || '').split(' ')[0] || 'there';
  const template = business?.autoReplyTemplate || business?.reply_template || 'Thanks for reaching out!';
  const message = template.replace('{{first_name}}', firstName);
  let finalMessage = message;

  if (channel === 'whatsapp') {
    try {
      const status = await whatsappQr.getStatus(businessId);
      const cp = status && status.connectedPhone ? status.connectedPhone : null;
      if (cp) {
        const formatted = cp.startsWith('+') ? cp : `+${cp}`;
        finalMessage = `${message}\n\nOur WhatsApp: ${formatted}`;
      } else if (business && business.whatsapp_number) {
        const wp = String(business.whatsapp_number || '').trim();
        if (wp) {
          const formatted = wp.startsWith('+') ? wp : `+${wp}`;
          finalMessage = `${message}\n\nOur WhatsApp: ${formatted}`;
        }
      }
    } catch (err) {}
  }

  const now = new Date().toISOString();
  try {
    const claimed = await db.runWithResult(
      'UPDATE leads SET auto_reply_sent_at = ? WHERE id = ? AND (auto_reply_sent_at IS NULL OR auto_reply_sent_at = ?)',
      [now, lead.id, '']
    );

    if (!claimed) return;

    if (realSendFn) {
      try {
        await realSendFn(finalMessage);
        await addHistory(lead.id, 'autoreply', channel, 'Auto-reply sent', finalMessage);
      } catch (err) {
        await addHistory(lead.id, 'system', channel, 'Auto-reply failed to send', err.message);
      }
    } else {
      await addHistory(lead.id, 'autoreply', channel, 'Auto-reply sent', finalMessage);
    }
  } catch (err) {
    await addHistory(lead.id, 'system', channel, 'Auto-reply claim failed', err.message);
  }
}

function verifyWhatsApp(query) {
  if (query['hub.mode'] === 'subscribe' && query['hub.verify_token'] === VERIFY_TOKEN) {
    return { status: 200, raw: query['hub.challenge'] };
  }
  return { status: 403, json: { error: 'Verification failed' } };
}

function verifyFacebook(query) {
  if (query['hub.mode'] === 'subscribe' && query['hub.verify_token'] === VERIFY_TOKEN) {
    return { status: 200, raw: query['hub.challenge'] };
  }
  return { status: 403, json: { error: 'Verification failed' } };
}

async function handleWhatsApp(body) {
  try {
    const entry = body.entry?.[0];
    const change = entry?.changes?.[0]?.value;
    const phoneNumberId = change?.metadata?.phone_number_id;
    const message = change?.messages?.[0];
    if (!message) return { status: 200, json: { ignored: true } };

    const businessId = await findBusinessId('whatsapp', phoneNumberId);
    if (!businessId) return { status: 200, json: { ignored: true, reason: 'Unmapped WhatsApp account' } };

    const senderName = change.contacts?.[0]?.profile?.name;
    const actualPhone = getRealWhatsAppPhone(change, message, businessId);

    const lead = await getOrCreateLead(businessId, 'whatsapp', actualPhone || message.from, senderName, actualPhone, message.text?.body || '');
    await sendAutoReply(businessId, lead, 'whatsapp');
    return { status: 200, json: { ok: true, leadId: lead.id } };
  } catch (err) {
    return { status: 500, json: { error: err.message } };
  }
}

async function handleFacebookLead(body) {
  try {
    const entry = body.entry?.[0];
    const change = entry?.changes?.[0]?.value;
    const pageId = entry?.id;
    const businessId = await findBusinessId('facebook', pageId);
    if (!businessId) return { status: 200, json: { ignored: true, reason: 'Unmapped Facebook page' } };

    const lead = await getOrCreateLead(businessId, 'facebook', change.leadgen_id, 'New Facebook lead', null, 'Submitted a lead form');
    await sendAutoReply(businessId, lead, 'facebook');
    return { status: 200, json: { ok: true, leadId: lead.id } };
  } catch (err) {
    return { status: 500, json: { error: err.message } };
  }
}

async function handleFacebookMessenger(body) {
  try {
    const entry = body.entry?.[0];
    const messaging = entry?.messaging?.[0];
    const pageId = entry?.id;

    if (!messaging || !messaging.message) return { status: 200, json: { ignored: true } };

    const businessId = await findBusinessId('facebook', pageId);
    if (!businessId) return { status: 200, json: { ignored: true, reason: 'Unmapped Facebook page' } };

    const senderId = messaging.sender?.id;
    const text = messaging.message?.text || '';

    const lead = await getOrCreateLead(businessId, 'facebook', senderId, 'Facebook Contact', senderId, text);
    await sendAutoReply(businessId, lead, 'facebook');

    return { status: 200, json: { ok: true, leadId: lead.id } };
  } catch (err) {
    return { status: 500, json: { error: err.message } };
  }
}

async function handleInstagram(body) {
  try {
    const entry = body.entry?.[0];
    const messaging = entry?.messaging?.[0];
    const igAccountId = entry?.id;
    const businessId = await findBusinessId('instagram', igAccountId);
    if (!businessId) return { status: 200, json: { ignored: true, reason: 'Unmapped Instagram account' } };

    const senderId = messaging?.sender?.id;
    const text = messaging?.message?.text || '';
    const lead = await getOrCreateLead(businessId, 'instagram', senderId, 'Instagram contact', senderId, text);
    await sendAutoReply(businessId, lead, 'instagram');
    return { status: 200, json: { ok: true, leadId: lead.id } };
  } catch (err) {
    return { status: 500, json: { error: err.message } };
  }
}

async function connectChannelAccount(businessId, body) {
  const { channel, accountId } = body;
  if (!channel || !accountId) return { status: 400, json: { error: 'channel and accountId are required' } };
  await db.upsertChannelAccount(businessId, channel, accountId);
  return { status: 200, json: { connected: true, channel, accountId } };
}

module.exports = {
  verifyWhatsApp,
  verifyFacebook,
  handleWhatsApp,
  handleFacebookLead,
  handleFacebookMessenger,
  handleInstagram,
  connectChannelAccount,
  getOrCreateLead,
  sendAutoReply,
  findBusinessId,
};