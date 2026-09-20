#!/usr/bin/env node
const db = require('../db');

(async function(){
  try{
    const rows = await db.all("SELECT id, name, phone, mapping_file, captured_at FROM leads WHERE mapping_file IS NOT NULL AND mapping_file != '' ORDER BY captured_at DESC LIMIT 10");
    if(!rows || rows.length===0){
      console.log('No leads with mapping_file set found.');
      process.exit(0);
    }
    console.log('Sample mapped leads:');
    for(const r of rows){
      console.log(`- id=${r.id} name=${r.name} phone=${r.phone || '—'} mapping_file=${r.mapping_file} captured=${r.captured_at}`);
    }
    process.exit(0);
  }catch(e){ console.error('Failed to query mapped leads:', e.message); process.exit(2); }
})();
