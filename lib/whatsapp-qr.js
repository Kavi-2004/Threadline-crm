// lib/whatsapp-qr.js
//
// Lets a business connect their own WhatsApp number by scanning a QR code
// (no Meta Business account needed). This uses Baileys, which links to a
// real WhatsApp account the same way WhatsApp Web does — it's NOT Meta's
// official WhatsApp Business Platform. That means: no app-review wait, but
// it's against WhatsApp's Terms of Service for automated/business use, and
// the connected number can be banned by WhatsApp at any time with no
// appeal. For anything client-facing/production, the Meta Cloud API path
// in routes/webhooks.js is the compliant option — this QR path is the fast
// way to get real messages flowing in for testing or low-risk personal use.
//
// Each business gets its own session —
// keyed by businessId — so several businesses can each connect a different
// WhatsApp number from the same server.
//
// Beyond just holding the connection open, this now also:
//   - listens for real inbound messages and saves them as CRM leads,
//     capturing the sender's phone number, WhatsApp display name, and the
//     message text (routes/webhooks.js already has all that lead-creation
//     logic for the Meta webhook path — we reuse it here instead of
//     duplicating it)
//   - sends the business's real auto-reply text message back to the
//     customer over the same WhatsApp connection
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const { getOrCreateLead, sendAutoReply } = require('../routes/webhooks');
const { resolveWhatsAppSender } = require('./resolve-whatsapp-number'); // <-- අලුතින් එකතු කරන ලදි

const SESSION_ROOT = path.join(__dirname, '..', 'auth_info_baileys');

// One entry per business: { sock, qrDataUrl, status }
const sessions = new Map();

function sessionDirFor(businessId) {
  return path.join(SESSION_ROOT, businessId);
}

function getSession(businessId) {
  return sessions.get(businessId) || { sock: null, qrDataUrl: null, status: 'not_connected', connectedPhone: null };
}

function setSession(businessId, patch) {
  sessions.set(businessId, { ...getSession(businessId), ...patch });
}

function parseWhatsAppNumberFromJid(jid) {
  if (!jid || typeof jid !== 'string') return null;
  const local = jid.split('@')[0];
  return local && /^[0-9]+$/.test(local) ? local : null;
}

// Pulls readable text out of the various WhatsApp message shapes we're
// likely to receive (plain text, replies, and captions on media).
function extractMessageText(message) {
  if (!message) return '';
  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption ||
    message.buttonsResponseMessage?.selectedDisplayText ||
    message.listResponseMessage?.title ||
    ''
  );
}

async function startWhatsAppQR(businessId) {
  const current = getSession(businessId);
  if (current.status === 'connected' || current.status === 'connecting') return;

  setSession(businessId, { status: 'connecting' });
  const { state, saveCreds } = await useMultiFileAuthState(sessionDirFor(businessId));

  const sock = makeWASocket({
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: 'silent' }),
  });
  setSession(businessId, { sock });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      const qrDataUrl = await QRCode.toDataURL(qr);
      setSession(businessId, { qrDataUrl, status: 'waiting_scan' });
    }

    if (connection === 'open') {
      const connectedPhone = parseWhatsAppNumberFromJid(sock.user?.id) || parseWhatsAppNumberFromJid(state.creds?.me?.id);
      setSession(businessId, { status: 'connected', qrDataUrl: null, connectedPhone });
      console.log(`WhatsApp connected via QR for business ${businessId}`);
    }

    if (connection === 'close') {
      const shouldReconnect = (lastDisconnect?.error)?.output?.statusCode !== DisconnectReason.loggedOut;
      setSession(businessId, { status: 'disconnected', qrDataUrl: null, connectedPhone: shouldReconnect ? getSession(businessId).connectedPhone : null });
      if (shouldReconnect) {
        startWhatsAppQR(businessId);
      } else {
        console.log(`WhatsApp logged out for business ${businessId}`);
        const dir = sessionDirFor(businessId);
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
        sessions.delete(businessId);
      }
    }
  });

  sock.ev.on('creds.update', saveCreds);

  // --- Turn real inbound WhatsApp messages into CRM leads ---
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      try {
        const remoteJid = msg.key?.remoteJid;
        if (!remoteJid) continue;
        if (msg.key.fromMe) continue; // don't turn our own outgoing messages into leads
        if (remoteJid === 'status@broadcast') continue;
        if (remoteJid.endsWith('@g.us')) continue; // skip group chats, leads are 1:1 contacts

        const text = extractMessageText(msg.message);
        if (!text) continue; // skip reactions, receipts, etc. with no readable text

        const displayName = msg.pushName || null;

        // WhatsApp අංකය නිවැරදිව ලබාගැනීම සඳහා ලිව්ව ෆයිල් එක භාවිත කිරීම (LID රිසෝල්ව් කිරීම)
        const senderInfo = await resolveWhatsAppSender(sock, msg);
        // resolved වූ ෆෝන් නම්බර් එක නැත්නම් පමණක් remoteJid එක පාවිච්චි කරයි
        const phone = senderInfo.phone || remoteJid.split('@')[0];

        const lead = await getOrCreateLead(businessId, 'whatsapp', remoteJid, displayName, phone, text);

        await sendAutoReply(businessId, lead, 'whatsapp', async (replyText) => {
          await sock.sendMessage(remoteJid, { text: replyText });
        });
      } catch (err) {
        console.error(`Failed to process inbound WhatsApp message for business ${businessId}:`, err.message);
      }
    }
  });
}

function normalizeWhatsAppRecipient(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';

  const localPart = raw.includes('@') ? raw.split('@')[0] : raw;
  const digits = localPart.replace(/\D/g, '');
  if (!digits) return '';

  // Treat very long opaque IDs as invalid customer numbers.
  if (digits.length < 9 || digits.length > 13) return '';

  if (digits.startsWith('0') && digits.length === 10) return `94${digits.slice(1)}`;
  if (digits.startsWith('00')) return digits.slice(2);

  return digits;
}

function getStatus(businessId) {
  const { status, qrDataUrl, connectedPhone } = getSession(businessId);
  return { status, qrDataUrl, connectedPhone };
}

async function sendWhatsAppReply(businessId, lead, messageText) {
  const text = String(messageText || '').trim();
  if (!text) {
    return { ok: false, status: 'empty', message: 'Message is empty' };
  }

  const { sock } = getSession(businessId);
  if (!sock) {
    return { ok: false, status: 'not_connected', message: 'WhatsApp is not connected for this business' };
  }

  const targetPhone = lead?.phone || lead?.remoteJid || null;
  if (!targetPhone) {
    return { ok: false, status: 'missing_phone', message: 'No WhatsApp number found for this lead' };
  }

  const normalizedPhone = normalizeWhatsAppRecipient(targetPhone);
  if (!normalizedPhone) {
    return { ok: false, status: 'invalid_phone', message: 'The lead phone number is not a valid WhatsApp number' };
  }

  const remoteJid = `${normalizedPhone}@s.whatsapp.net`;

  try {
    await sock.sendMessage(remoteJid, { text });
    return { ok: true, status: 'sent', to: remoteJid };
  } catch (err) {
    return { ok: false, status: 'failed', message: err.message || 'Failed to send WhatsApp message' };
  }
}

async function disconnectWhatsApp(businessId) {
  const { sock } = getSession(businessId);
  if (sock) {
    await sock.logout().catch(() => {});
  }
  sessions.delete(businessId);
  const dir = sessionDirFor(businessId);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  return { status: 'not_connected' };
}

module.exports = { startWhatsAppQR, getStatus, sendWhatsAppReply, disconnectWhatsApp };