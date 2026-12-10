import {DatabaseSync} from 'node:sqlite';

// Install on the existing OpenWA client for the same WhatsApp account as Baileys.
// Use a persistent local database path, separately from the Kimi application database.
export async function attachKimiInbox(client,{url,token,database,resolvePhone,allowPhone=()=>true,acceptUnresolved=true,allowMessage=()=>true}){
  if(!url||!token||!database)throw Error('Missing OpenWA bridge configuration');
  const db=new DatabaseSync(database);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS pending(id TEXT PRIMARY KEY,source TEXT,body TEXT,kind TEXT)");
  db.exec('CREATE TABLE IF NOT EXISTS arrival(id TEXT PRIMARY KEY,ts TEXT)');
  const insert=db.prepare('INSERT OR IGNORE INTO pending VALUES(?,?,?,?)');
  function remove(id){
    db.prepare('DELETE FROM pending WHERE id=?').run(id);
    db.prepare('DELETE FROM arrival WHERE id=?').run(id);
  }
  let active=false;
  async function flush(){
    if(active)return;active=true;
    try{
      for(const m of db.prepare('SELECT pending.*,arrival.ts FROM pending LEFT JOIN arrival USING(id) ORDER BY pending.rowid').all()){
        if(m.kind==='ciphertext'){remove(m.id);continue;}
        let from=m.source;
        if(!/^\d+@(c\.us|s\.whatsapp\.net)$/.test(from)){
          from=await resolvePhone?.(from);
          if(!from||!/^\d+@(c\.us|s\.whatsapp\.net)$/.test(from)){console.warn('Kimi has a pending sender identity to resolve.');continue;}
        }
        if(!allowPhone('+'+from.split('@')[0])){
          remove(m.id);
          continue;
        }
        const r=await fetch(url,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({event:'onMessage',historical:!m.ts,data:{from,id:m.ts?m.id:'recovered:'+m.id,body:m.body,type:m.kind,timestamp:m.ts||new Date().toISOString()}}),signal:AbortSignal.timeout(25000)});
        if(!r.ok){if(r.status>=500)break;continue;}
        remove(m.id);
      }
    }catch{console.warn('Kimi inbox delivery pending. The bridge will retry.');}finally{active=false;}
  }
  await client?.onMessage(m=>{
    const from=typeof m.from==='string'?m.from:m.from?._serialized;
    if(!from||m.fromMe||m.self==='out'||m.id?.fromMe||m.isGroupMsg||from.endsWith('@g.us')||from.endsWith('@broadcast')||from.endsWith('@newsletter'))return;
    const id=typeof m.id==='string'?m.id:m.id?._serialized||m.id?.id;
    const phoneId=/^\d+@(c\.us|s\.whatsapp\.net)$/.test(from);
    if(!id||(phoneId?!allowPhone('+'+from.split('@')[0]):!acceptUnresolved))return;
    if(!allowMessage(m,phoneId?'+'+from.split('@')[0]:null))return;
    if(m.type==='ciphertext')return;
    const t=Number(m.timestamp??m.t);
    if(Number.isFinite(t))db.prepare('INSERT OR IGNORE INTO arrival VALUES(?,?)').run(id,new Date(t<1e12?t*1000:t).toISOString());
    insert.run(id,from,!m.type||m.type==='chat'?String(m.body||''):'',m.type||'chat');
    void flush();
  });
  const timer=setInterval(flush,5000);timer.unref();void flush();
  return ()=>clearInterval(timer);
}

