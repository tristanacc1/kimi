// Executes inside Kimi's OpenWA client. Read only the ten enrolled chats,
// without opening a conversation, sending a receipt or depending on Baileys.
export async function readChat({jid,since,account}){
  const api=window.WAPI;
  if(String(await api.getHostNumber()).replace(/\D/g,'')!==account||await api.getState()!=='CONNECTED')throw Error('OpenWA unavailable');
  const chat=await api.getChat(jid);
  const canonical=chat?.id?._serialized;
  if(!/^\d+@(lid|c\.us)$/.test(canonical)||chat.isGroup)throw Error('Direct chat missing');
  const rows=()=>chat.msgs._models;
  const oldest=()=>Math.min(...rows().map(m=>Number(m.t)).filter(Number.isFinite));
  // OpenWA's wrapper passes positional arguments. The installed WhatsApp
  // Web build expects one options object and starts with just the last item.
  for(let page=0;page<30&&!chat.msgs.msgLoadState?.noEarlierMsgs&&oldest()>=since;page++){
    const before=oldest();
    try{
      await window.require('WAWebChatLoadMessages').loadEarlierMsgs({chat,msgCollection:chat.msgs});
    }catch{
      await api.loadEarlierMessages(canonical);
    }
    if(oldest()>=before)break;
  }
  const all=await api.getAllMessagesInChat(canonical,true,false);
  if(!Array.isArray(all)||!all.length)throw Error('No WhatsApp history');
  const allowed=new Set([canonical,jid,jid.replace('@c.us','@s.whatsapp.net')]);
  const items=[];
  for(const m of all){
    const ts=Number(m.timestamp??m.t);
    if(!Number.isFinite(ts))throw Error('Unknown WhatsApp time');
    if(ts<since||m.isNotification||['e2e_notification','notification_template','notification','gp2','call_log','protocol','revoked','reaction'].includes(m.type))continue;
    const id=typeof m.id==='string'?m.id:m.id?._serialized;
    const out=Boolean(m.fromMe||m.id?.fromMe||m.self==='out');
    const remote=id?.split('_')[1];
    if(!id||!allowed.has(remote)||!id.startsWith(String(out)+'_')||m.isGroupMsg)throw Error('Unexpected message identity');
    const type=m.type||'chat';
    const body=type==='chat'?(m.body??m.content):m.caption;
    items.push({id,out,ts,type,body:typeof body==='string'?body:''});
  }
  return {items,latest:Number(chat.t)||0};
}

export function verifiedMessages(opening,{items,latest}){
  const start=Date.parse(opening.ts)/1000;
  const clean=s=>s.replace(/\s+/g,' ').trim();
  const sorted=items.slice().sort((a,b)=>a.ts-b.ts);
  const index=sorted.findIndex(m=>m.out&&m.type==='chat'&&Math.abs(m.ts-start)<=90&&clean(m.body)===clean(opening.body));
  if(index<0)throw Error('Opening unavailable');
  const messages=sorted.slice(index);
  if(latest>messages.at(-1).ts||messages.some(m=>m.type==='ciphertext'||(m.type==='chat'&&!m.body)))throw Error('Missing recent or encrypted message');
  return messages;
}

export async function scanOpenWA(client,db,allowed,token,account){
  const openings=db.prepare("SELECT phone,ts,body FROM messages WHERE actor='opening' AND state='accepted' ORDER BY ts").all().filter(r=>allowed.has(r.phone));
  const result={checked:0,failed:0,received:0,imported:0,verified:true,missing:[]};
  const seen=new Set();
  for(const row of openings){
    seen.add(row.phone);
    let timer;
    try{
      const batch=await Promise.race([
        client.evaluate(readChat,{account,jid:row.phone.slice(1)+'@c.us',since:Math.floor(Date.parse(row.ts)/1000)-90}),
        new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('History timeout')),12000);})
      ]);
      const messages=verifiedMessages(row,batch);
      const r=await fetch('http://127.0.0.1:4174/hooks/verified-history',{method:'POST',
        headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
        body:JSON.stringify({phone:row.phone,messages}),signal:AbortSignal.timeout(6000)});
      if(!r.ok)throw Error('History delivery failed');
      const saved=await r.json();
      if(!saved.verified)throw Error('Unchecked chat');
      result.imported+=saved.imported;
      result.received+=messages.filter(m=>!m.out).length;
      result.checked++;
    }catch{result.missing.push(row.phone.slice(-4));}
    finally{clearTimeout(timer);}
  }
  for(const p of allowed)if(!seen.has(p))result.missing.push(p.slice(-4));
  result.failed=result.missing.length;
  return result;
}
