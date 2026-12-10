import {openBatches,batchState} from './batches.mjs';
import {join} from 'node:path';
const db=openBatches(join(process.env.KIMI_DATA,'internal.sqlite'));
const job=batchState(db),[action,id]=process.argv.slice(2);
if(action==='status'){console.log(JSON.stringify(job));process.exit();}
if(!job||job.id!==id||job.state!=='queued')throw Error('No matching queued batch');
function normalized(value){
  return String(value??'').replace(/^https?:\/\/(?:www\.)?wa\.me\//i,'').split('?')[0].replace(/[^0-9]/g,'').replace(/^00/,'').replace(/^0/,'62');
}
function recorded(phone){
  const prior=db.prepare("SELECT phone FROM stores UNION SELECT phone FROM messages UNION SELECT phone FROM batch_store WHERE batch<>? OR state<>'ready'").all(id);
  return prior.some(row=>normalized(row.phone)===normalized(phone));
}
async function priorChat(phone){
  const response=await fetch('http://127.0.0.1:4180/kimi/prior-chat',{method:'POST',headers:{Authorization:'Bearer '+process.env.OPENWA_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({phone}),signal:AbortSignal.timeout(8000)});
  if(!response.ok)throw Error('Waiting for verified WhatsApp history');
  const {existing}=await response.json();
  if(typeof existing!=='boolean')throw Error('WhatsApp history unavailable');
  return existing;
}
if(action==='check'){
  const phones=process.argv.slice(4);
  for(const phone of phones){
    if(!/^\+628\d{7,12}$/.test(phone))throw Error('Invalid phone');
    console.log(phone,recorded(phone)||await priorChat(phone)?'skip':'eligible');
  }
  process.exit();
}
function transaction(fn){db.exec('BEGIN IMMEDIATE');try{fn();db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}}
if(action==='send'){
  const health=await (await fetch('http://127.0.0.1:4181/status',{signal:AbortSignal.timeout(4000)})).json();
  if(health.baileys!=='Connected')throw Error('Waiting for Baileys');
  let input='';for await(const piece of process.stdin)input+=piece;
  const rows=JSON.parse(input.replace(/^\uFEFF/,''));
  if(!Array.isArray(rows)||rows.length>10)throw Error('Expected up to ten verified sheet rows');
  transaction(()=>{
    if(db.prepare('SELECT 1 FROM batch_store WHERE batch=?').get(id))return;
    for(const {phone,name} of rows){
      if(!/^\+628\d{7,12}$/.test(phone)||typeof name!=='string'||!name.trim()||name.length>200)throw Error('Invalid or previously enrolled store');
      if(recorded(phone))continue;
      db.prepare("INSERT INTO batch_store VALUES(?,?,?,'ready',NULL,NULL)").run(phone,id,name);
    }
  });
  for(const r of rows){
    const candidate=db.prepare("SELECT * FROM batch_store WHERE batch=? AND phone=? AND name=? AND state='ready'").get(id,r.phone,r.name);
    if(!candidate)continue;
    if(recorded(r.phone)||await priorChat(r.phone)){
      db.prepare("UPDATE batch_store SET state='skipped' WHERE batch=? AND phone=? AND state='ready'").run(id,r.phone);
      continue;
    }
    const ts=new Date().toISOString(),msgId='opening/'+id+'/'+r.phone,body='halo apakah ini benar dari toko '+r.name+'?';
    let claimed=false;
    transaction(()=>{
      if(!db.prepare("UPDATE batch_store SET state='unconfirmed',ts=? WHERE phone=? AND state='ready'").run(ts,r.phone).changes)return;
      db.prepare("INSERT INTO stores(phone,name,owner,eligible,stage) VALUES(?,?,?,1,'review')").run(r.phone,r.name,job.pic);
      db.prepare("INSERT INTO messages VALUES(?,?,'opening',?,'unknown',?,NULL)").run(msgId,r.phone,body,ts);
      claimed=true;
    });
    if(!claimed)continue;
    try{
      const res=await fetch(process.env.BAILEYS_SEND_URL,{method:'POST',headers:{Authorization:'Bearer '+process.env.BAILEYS_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({to:r.phone.slice(1)+'@s.whatsapp.net',text:body,clientMessageId:msgId}),signal:AbortSignal.timeout(20000)});
      const ref=(await res.json()).messageId;if(!res.ok||!ref)throw Error('Unconfirmed send');
      transaction(()=>{
        db.prepare("UPDATE messages SET provider=?,state='accepted' WHERE id=?").run(ref,msgId);
        db.prepare("UPDATE stores SET contacted=?,sync='awaiting sheet',stage=CASE WHEN stage='review' THEN 'identity' ELSE stage END WHERE phone=?").run(ts,r.phone);
        db.prepare("UPDATE batch_store SET state='accepted',ref=? WHERE phone=?").run(ref,r.phone);
      });
    }catch{break;}
  }
}else if(action==='synced'){
  transaction(()=>{for(const phone of process.argv.slice(4)){
    if(db.prepare("UPDATE batch_store SET state='synced' WHERE batch=? AND phone=? AND state='accepted'").run(id,phone).changes)
      db.prepare("UPDATE stores SET sync='synced' WHERE phone=?").run(phone);
  }});
}else if(action==='finish'){
  if(job.rows.some(r=>r.state==='accepted'))throw Error('Sheet writes pending');
  db.prepare("UPDATE outreach_batch SET state=? WHERE id=?").run(job.rows.some(r=>r.state==='unconfirmed')?'finished - verify unconfirmed sends':'finished',id);
}else throw Error('Unknown operation');
console.log(JSON.stringify(batchState(db)));
