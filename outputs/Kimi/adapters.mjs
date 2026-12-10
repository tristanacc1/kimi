import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
export function adapters(env) {
  const demo=env.MODE!=='live', sheet=env.SHEET_ID;
  if(demo)return {rows:async()=>[{phone:'+19995550101',name:'Toko Contoh',eligible:true},{phone:'+19995550102',name:'Percetakan Demo',eligible:true}],send:async(p,b,id)=>'demo/'+id,mark:async()=>{}};
  const localPilot=env.PILOT_LOCAL==='1'&&env.OUTREACH_SCOPE==='internal';
  const required=['BAILEYS_SEND_URL','BAILEYS_TOKEN','OPENWA_TOKEN','OPERATOR_PASSWORD','INTRODUCTION'];
  if(!localPilot)required.push('GOOGLE_KEY_FILE','TEST_NUMBERS');
  for(const key of required)if(!env[key]?.trim())throw Error('Missing '+key);
  const account=localPilot?null:JSON.parse(readFileSync(env.GOOGLE_KEY_FILE,'utf8'));
  const allow=new Set((env.TEST_NUMBERS||'').split(',').map(s=>s.trim()).filter(Boolean));
  if(localPilot&&[...allow].some(p=>!/^\+[1-9]\d{7,14}$/.test(p)))throw Error('Invalid internal test number');
  const followThrough=localPilot&&Boolean(env.CONTACTED_BATCH_FILE);
  const batch=followThrough?JSON.parse(readFileSync(env.CONTACTED_BATCH_FILE,'utf8')):[];
  if(followThrough&&(!batch.length||batch.length!==allow.size||new Set(batch.map(s=>s.phone)).size!==batch.length||
    batch.some(s=>!allow.has('+'+s.phone)||!s.name)))throw Error('Contacted batch must match the recipient allowlist');
  let token='',expires=0;
  async function auth(){
    if(Date.now()<expires)return token;
    const enc=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
    const iat=Math.floor(Date.now()/1000);
    const jwt=enc({alg:'RS256',typ:'JWT'})+'.'+enc({iss:account.client_email,scope:'https://www.googleapis.com/auth/spreadsheets',aud:'https://oauth2.googleapis.com/token',iat,exp:iat+3600});
    const signed=createSign('RSA-SHA256').update(jwt).sign(account.private_key,'base64url');
    const r=await fetch('https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion:jwt+'.'+signed}),signal:AbortSignal.timeout(15000)});
    if(!r.ok)throw Error('Google authentication failed');const v=await r.json();token=v.access_token;expires=Date.now()+(v.expires_in-60)*1000;return token;
  }
  const base='https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(sheet);
  async function google(path,body){
    const r=await fetch(base+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+await auth(),'Content-Type':'application/json'},body:body&&JSON.stringify(body),signal:AbortSignal.timeout(20000)});
    if(!r.ok)throw Error('Google Sheets returned '+r.status);
    return r.json();
  }
  async function source(){
    const {values=[]}=await google('/values/'+encodeURIComponent("'Store'!A:AZ"));
    const [header=[],...data]=values;
    for(const h of ['Name','Whatsapp','Kimi Eligible','Contacted At'])if(header.filter(v=>v===h).length!==1)throw Error('Missing or duplicated Store header: '+h);
    const col=h=>header.indexOf(h);
    const phone=v=>{let n=String(v||'').replace(/[\s().-]/g,'');if(n.startsWith('00'))n='+'+n.slice(2);if(/^\d+$/.test(n)&&!n.startsWith('0'))n='+'+n;return n;};
    const rows=data.map((r,i)=>({phone:phone(r[col('Whatsapp')]),name:r[col('Name')],eligible:String(r[col('Kimi Eligible')]).toLowerCase()==='yes',contacted:r[col('Contacted At')],index:i+1}));
    const counts=new Map();for(const r of rows)counts.set(r.phone,(counts.get(r.phone)||0)+1);
    return {col:col('Contacted At'),rows:rows.filter(r=>r.name&&/^\+[1-9]\d{7,14}$/.test(r.phone)&&counts.get(r.phone)===1)};
  }
  const adapter={localPilot,followThrough,rows:async()=>{
      if(followThrough)return batch.map(s=>({phone:'+'+s.phone,name:s.name,eligible:true}));
      if(localPilot)return [...allow].map((phone,i)=>({phone,name:'Internal test '+(i+1),eligible:true}));
      return (await source()).rows;
    },
    send:async(p,body,id)=>{
      if(env.OUTREACH_SCOPE!=='production'&&!allow.has(p)&&!adapter.enrolled?.(p))throw Error('Recipient outside internal allowlist');
      const r=await fetch(env.BAILEYS_SEND_URL,{method:'POST',headers:{Authorization:'Bearer '+env.BAILEYS_TOKEN,'Content-Type':'application/json','Idempotency-Key':id},body:JSON.stringify({to:p.slice(1)+'@s.whatsapp.net',text:body,clientMessageId:id}),signal:AbortSignal.timeout(15000)});
      if(!r.ok)throw Error('Gateway submission failed');const v=await r.json();return v.messageId||v.key?.id;
    },
    mark:async(p,ts)=>{
      const s=await source(),row=s.rows.find(r=>r.phone===p);if(!row)throw Error('Missing unique Sheet row');
      if(row.contacted===ts)return;
      if(row.contacted)throw Error('Check the existing contact timestamp in Store');
      const log=await google('/values/'+encodeURIComponent("'Kimi Contact Log'!A:B"));
      if(log.values?.some(([number])=>number===p))throw Error('Waiting for Store contact lookup');
      // The Store formula joins on phone. Sorting Store while a send is in flight is safe.
      await google('/values/'+encodeURIComponent("'Kimi Contact Log'!A:B")+':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS',{values:[[p,ts]]});
      if(!(await source()).rows.some(r=>r.phone===p&&r.contacted===ts))throw Error('Waiting for Store contact lookup');
    }};
  return adapter;
}


