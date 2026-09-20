#!/usr/bin/env node
const db = require('../db');

(async function(){
  try{
    console.log('Ensuring mapping_file column exists on leads...');
    // Try generic ALTER; if fails, ignore (db.initSchema handles other backends)
    try{
      await db.exec(`ALTER TABLE leads ADD COLUMN mapping_file TEXT;`);
      console.log('Added mapping_file column (ALTER TABLE ran).');
    }catch(e){
      // Might be sqlite with column already present or PG/MSSQL which use different alter statements
      console.log('ALTER TABLE failed or column exists; attempting db.initSchema to ensure schema.');
      try{ await db.initSchema(); console.log('initSchema run.'); }catch(e2){ console.log('initSchema failed:', e2.message); }
    }
    process.exit(0);
  }catch(err){
    console.error('Failed to ensure column:', err.message);
    process.exit(2);
  }
})();
