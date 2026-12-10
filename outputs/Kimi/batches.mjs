import {DatabaseSync} from 'node:sqlite';
export function openBatches(path){
  const db=new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS outreach_batch(id TEXT PRIMARY KEY,pic TEXT NOT NULL,state TEXT NOT NULL); CREATE UNIQUE INDEX IF NOT EXISTS one_batch ON outreach_batch((1)) WHERE state='queued'; CREATE TABLE IF NOT EXISTS batch_store(phone TEXT PRIMARY KEY,batch TEXT,name TEXT,state TEXT,ts TEXT,ref TEXT)");
  return db;
}
export function queueBatch(db,id,pic){
  if(typeof id!=='string'||!/^[0-9a-f-]{36}$/i.test(id)||typeof pic!=='string'||!pic.trim()||pic.trim().length>80||/[\x00-\x1f]/.test(pic))throw Error('Enter a PIC name (1–80 characters).');
  const prior=db.prepare('SELECT * FROM outreach_batch WHERE id=?').get(id);
  if(prior)return prior;
  if(db.prepare("SELECT 1 FROM outreach_batch WHERE state='queued'").get())throw Error('A batch is already queued.');
  db.prepare("INSERT INTO outreach_batch VALUES(?,?,'queued')").run(id,pic.trim());
  return {id,pic:pic.trim(),state:'queued'};
}
export function batchState(db){
  const job=db.prepare('SELECT * FROM outreach_batch ORDER BY rowid DESC LIMIT 1').get();
  if(!job)return null;
  const rows=db.prepare('SELECT phone,name,state,ts FROM batch_store WHERE batch=? ORDER BY rowid').all(job.id);
  return {...job,rows};
}
export function refreshNumbers(db,set){
  for(const row of db.prepare("SELECT phone FROM messages WHERE actor='opening' AND state='accepted'").all())set.add(row.phone);
  return set;
}
