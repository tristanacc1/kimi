import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

const simple = value => value.toLowerCase().normalize('NFKC').replace(/[.!?,]+/g,' ').replace(/\s+/g,' ').trim();
export function classify(value) {
  const s = simple(value);
  if (/\b(unsubscribe|stop|berhenti|jangan (hubungi|chat|kontak|kirim)|do not contact)\b/.test(s)) return 'optout';
  if (/^(salah (nomor|sambung)|wrong number|bukan|bukan toko ini|tidak benar)$/.test(s)) return 'wrong';
  const confirmation=s.replace(/^(hallo|halo|selamat (pagi|siang|sore|malam))( (kak|ka|kk))? /,'')
    .replace(/ (ada apa|ada yang bisa (saya|kami) bantu)( (kak|ka|kk))?$/,'');
  if (/^(ya|iya|iyaa|betul|benar|bener|yes|yup)( (benar|betul|btul|kak|ka|kk|pak|bu|ini tokonya|dengan kami))*$/.test(confirmation)) return 'yes';
  return 'review';
}
function assessReply(body) {
  const value=simple(body);
  const declined=classify(body)==='optout'||/^(?:mohon )?maaf (?:tidak|nggak|gak|ga) (?:dulu|bisa)(?: ka| kak)?$/.test(value)||/\b((tidak|nggak|enggak|gak|ga|kurang|belum|tak) (begitu )?(tertarik|minat)|not interested|lewat dulu|tidak berminat)\b/.test(value);
  const interested=!declined&&(/\b(tertarik|berminat|mau (ikut|gabung)|ingin (ikut|gabung)|interested|tell me more|sounds good)\b/.test(value)||/^(boleh|mau|minat|silakan)$/.test(value));
  const question=body.includes('?')||/\b(apa|apakah|bagaimana|gimana|berapa|kapan|dimana|di mana|kenapa|maksudnya|how|what|when|where|why)\b/.test(value);
  return {interest:declined?'declined':interested?'interested':'unclear',question};
}

export function createService(path, io, introduction, {readOnly=false}={}) {
  const db = new DatabaseSync(path,{readOnly});
  if(!readOnly)db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS stores(phone TEXT PRIMARY KEY,name TEXT NOT NULL,eligible INTEGER DEFAULT 0,stage TEXT DEFAULT 'ready',contacted TEXT,sync TEXT DEFAULT '',owner TEXT DEFAULT '',note TEXT DEFAULT '',appointment TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,phone TEXT REFERENCES stores(phone),actor TEXT,body TEXT,state TEXT,ts TEXT,provider TEXT);
    CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY,phone TEXT,body TEXT,state TEXT DEFAULT 'pending',ts TEXT);
    CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY,phone TEXT,action TEXT,ts TEXT);
    CREATE TABLE IF NOT EXISTS help_resolutions(phone TEXT PRIMARY KEY REFERENCES stores(phone),through_row INTEGER NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS one_auto ON messages(phone,actor) WHERE actor IN ('opening','introduction');
    UPDATE messages SET state='unknown' WHERE state='sending';`);
  const run=(sql,...p)=>db.prepare(sql).run(...p);
  const one=(sql,...p)=>db.prepare(sql).get(...p);
  const all=(sql,...p)=>db.prepare(sql).all(...p);
  const now=()=>new Date().toISOString();
  const audit=(p,a)=>run('INSERT INTO audit(phone,action,ts) VALUES(?,?,?)',p,a,now());
  function tx(fn){db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}
  const store=p=>one('SELECT * FROM stores WHERE phone=?',p);
  function snapshot(){
    const messages=all("SELECT rowid AS sequence,* FROM messages WHERE actor!='store' OR body NOT IN ('[Incoming notification_template]','[Incoming notification]','[Incoming ciphertext]') ORDER BY ts,rowid");
    const stores=all('SELECT stores.*,coalesce(through_row,0) AS handled_through FROM stores LEFT JOIN help_resolutions USING(phone) ORDER BY name');
    const byPhone=new Map(stores.map(s=>[s.phone,s]));
    for(const s of stores)Object.assign(s,{responded:false,interest:'none',has_question:false,help_count:0});
    const introduced=new Set();
    for(const m of messages){
      const s=byPhone.get(m.phone);
      if(m.actor==='introduction'&&m.state==='accepted')introduced.add(m.phone);
      if(m.actor==='operator'&&m.state==='accepted')s.help_count=0;
      if(m.actor!=='store')continue;
      s.responded=true;
      if(!introduced.has(m.phone))continue;
      const assessment=assessReply(m.body);
      m.reply_interest=assessment.interest;
      m.reply_question=assessment.question;
      if(s.interest==='none'||assessment.interest!=='unclear')s.interest=assessment.interest;
      s.has_question ||= assessment.question;
      if(m.sequence>s.handled_through&&(assessment.interest==='interested'||assessment.question)&&!['rejected','agreed','opted_out','wrong_number'].includes(s.stage))s.help_count++;
    }
    for(const s of stores)if(s.stage==='rejected'){s.interest='declined';s.help_count=0;}
    return {stores,messages};
  }
  const locks=new Map();
  async function locked(p,fn){
    const prev=locks.get(p)??Promise.resolve();
    const task=prev.catch(()=>{}).then(fn);locks.set(p,task);
    try{return await task;}finally{if(locks.get(p)===task)locks.delete(p);}
  }
  function importRows(rows) {
    const seen=new Set();
    for(const r of rows){
      if(!/^\+[1-9]\d{7,14}$/.test(r.phone)||!r.name||seen.has(r.phone))throw Error('Invalid or duplicate contact in import');
      seen.add(r.phone);
    }
    tx(()=>{run('UPDATE stores SET eligible=0');for(const r of rows){
      run(`INSERT INTO stores(phone,name,eligible,contacted,stage) VALUES(?,?,?,?,?)
        ON CONFLICT(phone) DO UPDATE SET name=excluded.name,eligible=excluded.eligible,
        contacted=coalesce(stores.contacted,excluded.contacted),
        stage=CASE WHEN stores.stage='ready' AND excluded.contacted IS NOT NULL THEN 'review' ELSE stores.stage END`,
        r.phone,r.name,r.eligible===true?1:0,r.contacted||null,r.contacted?'review':'ready');
    }});
  }
  function accept(id,provider) {
    const m=one('SELECT * FROM messages WHERE id=?',id);
    run("UPDATE messages SET state='accepted',provider=? WHERE id=?",provider,id);
    if(m.actor==='opening'){
      run("UPDATE stores SET contacted=?,sync=?,stage=CASE WHEN stage='opening_pending' THEN 'identity' ELSE stage END WHERE phone=?",now(),io.localPilot?'local test':'pending',m.phone);
    } else if(m.actor==='introduction'){
      run("UPDATE stores SET stage='reply' WHERE phone=? AND stage='intro_pending'",m.phone);
    }
    audit(m.phone,m.actor+' accepted');
  }
  function enrollContacted(rows) {
    tx(()=>{
      for(const row of rows){
        const s=store(row.phone);
        if(!s?.contacted||!one("SELECT 1 FROM messages WHERE phone=? AND actor='opening' AND state='accepted'",row.phone)){
          throw Error('Follow-through requires a recorded opening for every store');
        }
        run("UPDATE stores SET eligible=1,stage='identity' WHERE phone=? AND stage='contacted'",row.phone);
      }
    });
  }
  async function send(p,actor,body,id=randomUUID(),eventId=null,reviewed=false){
    if(!body.trim())throw Error('Message is empty');
    const s=store(p);
    if(actor==='opening'&&(!s?.eligible||s.stage!=='ready'||s.contacted))throw Error('Store is ineligible or already contacted');
    if(actor==='introduction'&&(!s.eligible||(s.stage!=='identity'&&!(reviewed&&s.stage==='review'))))throw Error('Introduction unavailable');
    if(actor==='operator'&&!['live','review','agreed'].includes(s?.stage))throw Error('Take over this conversation before replying');
    tx(()=>{run("INSERT INTO messages VALUES(?,?,?,?,'sending',?,NULL)",id,p,actor,body,now());
      if(eventId)run("UPDATE events SET state='done' WHERE id=?",eventId);
      if(actor!=='operator')run('UPDATE stores SET stage=? WHERE phone=?',actor==='opening'?'opening_pending':'intro_pending',p);});
    let ref;
    try{ref=await io.send(p,body,id);if(!ref)throw Error('Missing gateway acknowledgment');}
    catch(e){tx(()=>{run("UPDATE messages SET state='unknown' WHERE id=?",id);run("UPDATE stores SET stage='review' WHERE phone=?",p);audit(p,'Delivery requires reconciliation');});throw Error('Delivery uncertain. Check the sending account before reconciliation.');}
    tx(()=>accept(id,String(ref)));
  }
  function closeDecline(p,body){
    if(assessReply(body).interest!=='declined')return false;
    const stage=classify(body)==='optout'?'opted_out':'rejected';
    const result=run("UPDATE stores SET stage=? WHERE phone=? AND (stage IN ('identity','reply','review','live','contacted') OR (?='opted_out' AND stage='rejected'))",stage,p,stage);
    if(result.changes)audit(p,stage==='rejected'?'Not interested - deal closed':'Opted out');
    return result.changes>0;
  }
  function enqueue(p,id,body,{historical=false,timestamp=now()}={}){
    if(!p||!id||typeof body!=='string')throw Error('Invalid inbound event');
    if(['[Incoming ciphertext]','[Incoming notification_template]','[Incoming notification]'].includes(body))return;
    tx(()=>{if(!store(p))run("INSERT INTO stores(phone,name,stage) VALUES(?,?,'review')",p,p);
      // OpenWA and Baileys can report the same message under different chat addresses.
      const waId=/^(?:recovered:)?false_\d+@(?:lid|c\.us|s\.whatsapp\.net)_(.+)$/.exec(id)?.[1];
      if(waId){
        const prior=one("SELECT id,provider FROM messages WHERE phone=? AND actor='store' AND substr(provider,-?)=?",p,waId.length+1,'_'+waId);
        if(prior){
          if(historical&&!id.startsWith('recovered:')&&prior.provider.startsWith('recovered:')){
            run("UPDATE messages SET ts=?,provider=? WHERE id=?",timestamp,id,prior.id);
            run("UPDATE events SET ts=? WHERE id=?",timestamp,prior.id.slice(3));
          }
          return;
        }
      }
      const key=p+'/'+id;
      if(run('INSERT OR IGNORE INTO events(id,phone,body,ts,state) VALUES(?,?,?,?,?)',key,p,body,timestamp,historical?'done':'pending').changes){
        run("INSERT INTO messages VALUES(?,?, 'store',?,'received',?,?)",'in/'+key,p,body,timestamp,id);
        if(historical&&classify(body)==='optout')run("UPDATE stores SET stage='opted_out' WHERE phone=?",p);
        else if(historical&&!closeDecline(p,body)){
          run("UPDATE stores SET stage='review' WHERE phone=? AND stage='identity'",p);
          run(`UPDATE stores SET stage='live' WHERE phone=? AND stage='reply'
            AND EXISTS(SELECT 1 FROM messages WHERE phone=? AND actor='introduction' AND state='accepted' AND ts<=?)`,p,p,timestamp);
        }
      }});
  }
  // Reconcile only recorded history. Never call send() or drain() here.
  function reconcileHistory(p,messages){
    const opening=one("SELECT * FROM messages WHERE phone=? AND actor='opening' AND state='accepted'",p);
    const first=messages?.[0];
    const clean=s=>s.replace(/\s+/g,' ').trim();
    if(!opening||!first?.out||clean(first.body)!==clean(opening.body)||Math.abs(Date.parse(opening.ts)/1000-first.ts)>90)throw Error('Opening mismatch');
    let imported=0;
    const recorded=all('SELECT id,provider,actor,ts,body FROM messages WHERE phone=?',p);
    const chatId=id=>id?.replace(/^(?:recovered:)?(?:true|false)_\d+@(?:lid|s\.whatsapp\.net|c\.us)_/,'');
    const existing=new Map(recorded.filter(r=>r.provider).map(r=>[chatId(r.provider),r]));
    const observed=new Set();
    for(const [i,m] of messages.entries()){
      if(!/^((true)|(false))_\d+@(lid|c\.us|s\.whatsapp\.net)_.+$/.test(m.id)||!m.id.startsWith(String(m.out)+'_')||!Number.isFinite(m.ts)||typeof m.body!=='string')throw Error('Invalid history');
      const ts=new Date(m.ts*1000).toISOString(),key=chatId(m.id);
      if(observed.has(key))continue;
      observed.add(key);
      const old=i===0?opening:existing.get(key);
      if(old){
        if((old.actor==='store')===m.out)throw Error('Direction mismatch');
        if(old.actor==='store'&&(old.ts!==ts||old.provider!==m.id||m.type==='chat'&&old.body!==m.body)){
          const body=m.type==='chat'?m.body:old.body;
          tx(()=>{
            run('UPDATE messages SET ts=?,provider=?,body=? WHERE id=?',ts,m.id,body,old.id);
            run('UPDATE events SET ts=?,body=? WHERE id=?',ts,body,old.id.slice(3));
            if(classify(body)==='optout')run("UPDATE stores SET stage='opted_out' WHERE phone=?",p);
            else closeDecline(p,body);
          });
        }
        continue;
      }
      if(m.out){
        // A message typed in WhatsApp Desktop is a human takeover.
        const prior=recorded.find(r=>r.actor!=='store'&&!r.provider&&clean(r.body)===clean(m.body)&&Math.abs(Date.parse(r.ts)-m.ts*1000)<90000);
        if(prior)continue;
        tx(()=>{
          run("INSERT OR IGNORE INTO messages VALUES(?,?,'operator',?,'accepted',?,?)",'wa/'+p+'/'+key,p,m.body||'[Outgoing '+m.type+']',ts,m.id);
          run("UPDATE stores SET stage='live' WHERE phone=? AND stage IN ('review','identity','reply')",p);
        });
      }else{
        enqueue(p,m.id,m.type==='chat'?m.body:'[Incoming '+m.type+']'+(m.body?' '+m.body:''),{historical:true,timestamp:ts});
        imported++;
      }
    }
    const complete=recorded.every(m=>!m.provider||m.actor==='opening'||m.provider==='operator-verified'||['[Incoming notification_template]','[Incoming notification]','[Incoming ciphertext]'].includes(m.body)||observed.has(chatId(m.provider)));
    return {verified:complete,imported};
  }
  async function drain(p){await locked(p,async()=>{
    for(const e of all("SELECT * FROM events WHERE phone=? AND state='pending' ORDER BY rowid",p)){
      const s=store(p),intent=classify(e.body);
      // If an introduction was already reserved during an earlier process lifetime, never submit it again.
      if(s.stage==='identity'&&intent==='yes'&&s.eligible){
        try{await send(p,'introduction',introduction,randomUUID(),e.id);}catch{run("UPDATE stores SET stage='review' WHERE phone=?",p);}
      }else{
        let next=s.stage;
        if(intent==='optout')next='opted_out';
        else if(['identity','reply','review','live','contacted'].includes(s.stage)&&assessReply(e.body).interest==='declined')next='rejected';
        else if(['ready','identity','opening_pending','intro_pending'].includes(s.stage))next=intent==='wrong'?'wrong_number':'review';
        else if(s.stage==='reply')next='live';
        if(next!==s.stage)tx(()=>{run('UPDATE stores SET stage=? WHERE phone=?',next,p);audit(p,next);});
      }
      run("UPDATE events SET state='done' WHERE id=?",e.id);
    }
  });}
  async function sync(){
    for(const s of all("SELECT * FROM stores WHERE sync IN ('pending','retry')")){
      try{await io.mark(s.phone,s.contacted);run("UPDATE stores SET sync='synced' WHERE phone=?",s.phone);}
      catch{run("UPDATE stores SET sync='retry' WHERE phone=?",s.phone);}
    }
  }
  async function sendCheckedIntroductions(allowed){
    const batch=all("SELECT phone FROM stores WHERE eligible=1 AND stage IN ('review','identity')");
    let sent=0,failed=0;
    for(const {phone} of batch){
      if(!allowed(phone))continue;
      await locked(phone,async()=>{
        const s=store(phone);
        if(!s.eligible||!['review','identity'].includes(s.stage))return;
        if(one("SELECT 1 FROM messages WHERE phone=? AND actor IN ('introduction','operator')",phone))return;
        const last=one(`SELECT body FROM messages WHERE phone=? AND actor='store'
          AND body NOT IN ('[Incoming notification_template]','[Incoming notification]')
          ORDER BY ts DESC,rowid DESC LIMIT 1`,phone);
        if(!last||classify(last.body)!=='yes')return;
        try{await send(phone,'introduction',introduction,randomUUID(),null,true);sent++;}
        catch{failed++;}
      });
    }
    return {sent,failed};
  }
  return {db,store,importRows,enrollContacted,enqueue,reconcileHistory,drain,sync,sendCheckedIntroductions,
    recover:async()=>{run("UPDATE stores SET stage='review' WHERE stage IN ('opening_pending','intro_pending')");for(const s of all("SELECT phone FROM stores WHERE stage IN ('live','review','reply','identity','contacted')")){
        const last=all("SELECT body FROM messages WHERE phone=? AND actor='store' ORDER BY ts DESC,rowid DESC",s.phone).find(m=>assessReply(m.body).interest!=='unclear');
        if(last)closeDecline(s.phone,last.body);
      }
      for(const e of all("SELECT DISTINCT phone FROM events WHERE state='pending'"))await drain(e.phone);},
    open:p=>locked(p,()=>send(p,'opening','halo apakah ini benar dari toko '+store(p).name+'?')),
    manual:(p,body,id)=>locked(p,()=>{const old=one("SELECT * FROM messages WHERE id=?",id);if(old){if(old.phone!==p||old.actor!=='operator'||old.body!==body||old.state!=='accepted')throw Error('Check the existing message before retrying');return;}return send(p,'operator',body,id);}),
    edit:(p,stage,owner,note,appointment)=>locked(p,()=>tx(()=>{
      const s=store(p);if(!s)throw Error('Unknown store');
      if(stage!==s.stage && !({live:['ready','identity','reply','review'],agreed:['live','review'],rejected:['live','review','agreed'],opted_out:['live','review','agreed']}[stage]||[]).includes(s.stage))throw Error('Stage transition unavailable');
      run('UPDATE stores SET stage=?,owner=?,note=?,appointment=? WHERE phone=?',stage,owner,note,appointment,p);audit(p,'Operator saved '+stage);
    })),
    reconcile:(p,id,accepted)=>locked(p,()=>tx(()=>{const m=one("SELECT * FROM messages WHERE id=? AND phone=? AND state='unknown'",id,p);if(!m)throw Error('No uncertain send');
      if(accepted)accept(id,'operator-verified');else run("UPDATE messages SET state='failed' WHERE id=?",id);audit(p,'Reconciled delivery');})),
    resolveHelp:(p,through)=>locked(p,()=>tx(()=>{
      if(!Number.isSafeInteger(through)||!one("SELECT 1 FROM messages WHERE phone=? AND rowid=? AND actor='store'",p,through))throw Error('Select the latest visible store reply');
      run('INSERT INTO help_resolutions VALUES(?,?) ON CONFLICT(phone) DO UPDATE SET through_row=max(through_row,excluded.through_row)',p,through);
      audit(p,'Operator marked help handled');
    })),
    snapshot
  };
}


