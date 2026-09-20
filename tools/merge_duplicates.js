// tools/merge_duplicates.js
// One-time script to merge duplicate leads by sender_id and phone.
// Run from repository root: `node tools/merge_duplicates.js`

const db = require('../db');

async function mergeGroups(groups, keyName) {
  for (const g of groups) {
    if (g.count < 2) continue;
    console.log(`Merging ${g.count} leads for ${keyName}=${g.key}`);
    const leads = await db.all('SELECT * FROM leads WHERE business_id = ? AND ' + keyName + ' = ? ORDER BY captured_at ASC', [g.business_id, g.key]);
    if (!leads || leads.length < 2) continue;
    const keeper = leads[0];
    const toMerge = leads.slice(1);
    let totalMsgs = Number(keeper.message_count || 0);
    for (const dup of toMerge) {
      totalMsgs += Number(dup.message_count || 0);
      // move history
      await db.run('UPDATE history SET lead_id = ? WHERE lead_id = ?', [keeper.id, dup.id]);
      // delete duplicate lead
      await db.run('DELETE FROM leads WHERE id = ?', [dup.id]);
      console.log(` - merged ${dup.id} into ${keeper.id}`);
    }
    await db.run('UPDATE leads SET message_count = ? WHERE id = ?', [totalMsgs, keeper.id]);
    console.log(`Keeper ${keeper.id} now has ${totalMsgs} messages`);
  }
}

async function findGroupsBySender() {
  // Find sender_id duplicates
  const rows = await db.all(`SELECT business_id, sender_id as key, COUNT(*) as count FROM leads WHERE sender_id IS NOT NULL GROUP BY business_id, sender_id HAVING COUNT(*)>1`);
  return rows;
}

async function findGroupsByPhone() {
  const rows = await db.all(`SELECT business_id, phone as key, COUNT(*) as count FROM leads WHERE phone IS NOT NULL GROUP BY business_id, phone HAVING COUNT(*)>1`);
  return rows;
}

async function main() {
  try {
    const senderGroups = await findGroupsBySender();
    await mergeGroups(senderGroups, 'sender_id');
    const phoneGroups = await findGroupsByPhone();
    await mergeGroups(phoneGroups, 'phone');
    console.log('Merge complete');
    process.exit(0);
  } catch (err) {
    console.error('Error merging duplicates', err);
    process.exit(1);
  }
}

main();
