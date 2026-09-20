// lib/resolve-whatsapp-number.js
//
// WhatsApp is rolling out "LID" (Linked ID) privacy — instead of a real
// phone-number JID like 94771234567@s.whatsapp.net, some incoming messages
// only carry an opaque 117231316893950@lid. Baileys can resolve @lid back
// to the real phone number, but only if:
//   1) you check `senderPn` on the message first (Baileys often attaches
//      the real phone JID directly on the message when it's available), and
//   2) as a fallback, you ask sock.signalRepository.lidMapping — which only
//      works if Baileys has already learned that lid<->phone pairing from
//      the wire (it fires a 'lid-mapping.update' event when it does).
//
// If neither works yet, there's no way to get the real number for that
// message — WhatsApp just hasn't told your client. Store the lid and
// retry resolution later (e.g. next time that contact messages you).

/**
 * @param {object} sock - active Baileys socket (from whatsapp-qr.js)
 * @param {object} msg  - a message object from `messages.upsert`
 * @returns {Promise<{ phone: string|null, lid: string|null }>}
 */
async function resolveWhatsAppSender(sock, msg) {
  const remoteJid = msg.key.remoteJid || '';
  const participant = msg.key.participant || null; // set in group chats

  const jid = participant || remoteJid;

  // Not a LID at all — normal case, phone is already in the JID.
  if (jid.endsWith('@s.whatsapp.net')) {
    return { phone: jid.split('@')[0], lid: null };
  }

  if (!jid.endsWith('@lid')) {
    return { phone: null, lid: null };
  }

  // 1) Baileys sometimes attaches the resolved phone JID directly on the
  //    message (senderPn) even when remoteJid/participant is a @lid.
  const senderPn = msg.key.senderPn || msg.key.participantPn || null;
  if (senderPn) {
    return { phone: senderPn.split('@')[0], lid: jid };
  }

  // 2) Ask Baileys' own lid<->phone mapping store.
  try {
    if (sock?.signalRepository?.lidMapping?.getPNForLID) {
      const pn = await sock.signalRepository.lidMapping.getPNForLID(jid);
      if (pn) {
        return { phone: pn.split('@')[0], lid: jid };
      }
    }
  } catch (err) {
    console.warn('LID resolution failed for', jid, err.message);
  }

  // 3) Not resolvable yet — keep the lid, phone stays null for now.
  return { phone: null, lid: jid };
}

module.exports = { resolveWhatsAppSender };
