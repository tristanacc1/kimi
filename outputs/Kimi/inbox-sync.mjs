import {DatabaseSync} from 'node:sqlite';
export function aliases(db,allowed){
  const pairs=new Map();
  for(const {phone,provider} of db.prepare("SELECT phone,provider FROM messages WHERE actor='store'").all()){
    const lid=/^false_(\d+@lid)_/.exec(provider)?.[1];
    if(!lid||!allowed.has(phone))continue;
    const pn=phone.slice(1)+'@s.whatsapp.net';
    for(const [a,b] of [[lid,pn],[pn,lid]])pairs.set(a,pairs.has(a)&&pairs.get(a)!==b?null:b);
  }
  return pairs;
}

export function readBackup(m,normalize){
  const k=m.key,from=k?.remoteJid;
  if(!k?.id||k.fromMe||!/^\d+@(lid|s\.whatsapp\.net)$/.test(from))return;
  const content=normalize(m.message);
  if(!content)return;
  const body=content.conversation??content.extendedTextMessage?.text;
  const media=['image','video','audio','document','sticker','location','contact'].find(t=>content[t+'Message']);
  if(typeof body!=='string'&&!media)return;
  const source=[from,k.remoteJidAlt].find(a=>/^\d+@s\.whatsapp\.net$/.test(a))||from;
  return {from:source,id:'false_'+from+'_'+k.id,type:typeof body==='string'?'chat':media,body:body||'',timestamp:Number(m.messageTimestamp)};
}

export function backupQueue(path,history,allowed,token){
  const db=new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS backlog(id TEXT PRIMARY KEY,phone TEXT,body TEXT,kind TEXT,ts TEXT)');
  const opened=history.prepare("SELECT ts FROM messages WHERE phone=? AND actor='opening' AND state='accepted'");
  function save(m){
    if(!m||!m.from.endsWith('@s.whatsapp.net'))return;
    const phone='+'+m.from.split('@')[0];
    if(!allowed.has(phone))return;
    const t=m.timestamp*1000;
    if(!Number.isFinite(t)||!(t>=Math.floor(Date.parse(opened.get(phone)?.ts)/1000)*1000))return;
    db.prepare('INSERT OR IGNORE INTO backlog VALUES(?,?,?,?,?)').run(m.id,phone,m.body,m.type,new Date(t).toISOString());
  }
  let flushing=false;
  async function flush(){
    if(flushing)return;
    flushing=true;
    try{
      for(const m of db.prepare('SELECT * FROM backlog ORDER BY ts LIMIT 100').all()){
        const r=await fetch('http://127.0.0.1:4174/hooks/openwa',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
          body:JSON.stringify({event:'onMessage',historical:true,data:{from:m.phone.slice(1)+'@c.us',id:m.id,body:m.body,type:m.kind,timestamp:m.ts}}),signal:AbortSignal.timeout(6000)});
        if(r.ok)db.prepare('DELETE FROM backlog WHERE id=?').run(m.id);
      }
    }catch{}finally{flushing=false;}
  }
  return {save,flush};
}
