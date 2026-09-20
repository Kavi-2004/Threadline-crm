#!/usr/bin/env node
const db = require('../db');

(async function(){
  try{
    const rows = await db.all("SELECT lead_id, detail, created_at FROM history WHERE detail LIKE '%lid-mapping%' OR detail LIKE '%mapped via%' ORDER BY created_at DESC LIMIT 20");
    if(!rows || rows.length===0){
      console.log('No history entries mentioning lid-mapping or mapped via were found.');
      process.exit(0);
    }
    console.log('Recent history entries referencing mapping:');
    for(const r of rows){
      console.log(`- lead_id=${r.lead_id} created=${r.created_at} detail=${r.detail}`);
    }
    process.exit(0);
  }catch(e){ console.error('Search failed:', e.message); process.exit(2); }
})();
