#!/usr/bin/env node
const db = require('../db');

// Migration script: populate leads.mapping_file from history.detail entries
// Usage: BACKUP your DB first. Then run:
//   node tools/populate_mapping_file.js

async function run() {
  console.log('Starting migration: populate leads.mapping_file from history entries');
  try {
    // get leads that don't have mapping_file set
    const leads = await db.all("SELECT id, mapping_file FROM leads WHERE mapping_file IS NULL OR mapping_file = ''");
    console.log(`Found ${leads.length} leads without mapping_file`);

    let updated = 0;
    for (const lead of leads) {
      const rows = await db.all('SELECT detail, created_at FROM history WHERE lead_id = ? AND detail LIKE ? ORDER BY created_at DESC', [lead.id, '%mapped via %']);
      if (!rows || rows.length === 0) continue;
      // take the most recent matching history row
      const detail = rows[0].detail || '';
      // extract filename after `mapped via`
      const m = detail.match(/mapped via\s+([^\)\n]+)/i) || detail.match(/mapped via\s+(\S+)/i);
      if (m && m[1]) {
        let fname = m[1].trim();
        // strip trailing punctuation
        fname = fname.replace(/["'\)\.]+$/g, '');
        try {
          await db.run('UPDATE leads SET mapping_file = ? WHERE id = ?', [fname, lead.id]);
          console.log(`Lead ${lead.id} -> mapping_file = ${fname}`);
          updated++;
        } catch (e) {
          console.error(`Failed to update lead ${lead.id}: ${e.message}`);
        }
      }
    }

    console.log(`Migration complete. Updated ${updated} leads.`);
    process.exit(0);
  } catch (err) {
    console.error('Migration failed:', err.message);
    process.exit(2);
  }
}

run();
