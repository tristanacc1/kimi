import {scanOpenWA} from '../../outputs/Kimi/history.mjs';
import {refreshNumbers} from '../../outputs/Kimi/batches.mjs';
import express from 'express';
import QRCode from 'qrcode';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual,createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { existsSync,readFileSync,writeFileSync } from 'node:fs';
import makeWASocket, { DisconnectReason, useMultiFileAuthState, normalizeMessageContent } from 'baileys';
import {aliases,readBackup,backupQueue} from '../../outputs/Kimi/inbox-sync.mjs';
import { mountKimiSend } from '../../outputs/Kimi/baileys-route.mjs';
import { attachKimiInbox } from '../../outputs/Kimi/openwa-bridge.mjs';

const app = express();
const senderOnly=process.env.KIMI_SENDER_ONLY==='1';
const port=senderOnly?4181:4180;
const account = process.env.KIMI_ACCOUNT;
if(!/^[1-9]\d{7,14}$/.test(account))throw Error('Set KIMI_ACCOUNT to your international WhatsApp number');
const sessions = {
  baileys: { name: 'Baileys · sending', state: 'Starting', qr: '' },
  openwa: { name: 'OpenWA · inbox', state: 'Starting', qr: '' }
};
let baileySocket;
const authPointer='./private-sender-generation';
let generation=existsSync(authPointer)?Number(readFileSync(authPointer,'utf8')):0;
if(!Number.isSafeInteger(generation)||generation<0)throw Error('Invalid sender generation');
let checkHistory;
let existingChat;

const testNumbers = new Set((process.env.TEST_NUMBERS||'').split(',').map(n=>n.trim()).filter(Boolean));
const archive=process.env.CONTACTED_BATCH_FILE?new DatabaseSync(join(process.env.KIMI_DATA,'internal.sqlite'),{readOnly:true}):null;
if(archive){refreshNumbers(archive,testNumbers);setInterval(()=>refreshNumbers(archive,testNumbers),3000).unref();}
const known=jid=>archive?aliases(archive,testNumbers).get(jid):undefined;
const backup=senderOnly&&archive?backupQueue('./private-backup.sqlite',archive,testNumbers,process.env.OPENWA_TOKEN):null;
if(backup)setInterval(()=>void backup.flush(),5000).unref();
app.disable('x-powered-by');
app.use((req, res, next) => {
  if (!['127.0.0.1:'+port, 'localhost:'+port].includes(req.headers.host)) return res.sendStatus(403);
  res.set('Cache-Control', 'no-store').set('X-Frame-Options', 'DENY');
  next();
});
app.use(express.json());
app.post('/kimi/prior-chat',async(req,res)=>{
  const digest=value=>createHash('sha256').update(value).digest();
  if(!process.env.OPENWA_TOKEN||!timingSafeEqual(digest(req.get('authorization')||''),digest('Bearer '+process.env.OPENWA_TOKEN)))return res.sendStatus(403);
  const phone=req.body?.phone;
  if(!/^\+628\d{7,12}$/.test(phone||''))return res.sendStatus(400);
  if(!existingChat||sessions.openwa.state!=='Connected')return res.sendStatus(503);
  try{res.json({existing:await existingChat(phone)});}catch{res.sendStatus(503);}
});
if (senderOnly && process.env.BAILEYS_TOKEN) {
  mountKimiSend(app, () => {
    if (!baileySocket || sessions.baileys.state !== 'Connected') throw Error('Baileys is disconnected');
    return baileySocket;
  }, process.env.BAILEYS_TOKEN);
}
app.get('/', (req, res) => res.send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="refresh" content="3">
<title>Kimi · Link WhatsApp</title><style>body{font:16px system-ui;margin:40px auto;max-width:760px;padding:0 20px;color:#19392d}main{display:flex;flex-wrap:wrap;gap:24px}section{border:1px solid #b8cbc0;border-radius:12px;padding:16px;width:320px}img{width:260px;height:260px;image-rendering:pixelated}</style>
<h1>Link WhatsApp to Kimi</h1><p>On the phone for +${account}, open WhatsApp, select <b>Linked devices</b>, then <b>Link a device</b>. Scan the QR code below.</p>
<main>${[senderOnly?sessions.baileys:sessions.openwa].map(s=>'<section><h2>'+s.name+'</h2><p>'+s.state+'</p>'+(s.qr?'<img alt="WhatsApp pairing QR code" src="'+s.qr+'">':'')+'</section>').join('')}</main>
<p>${senderOnly?'<a href="http://127.0.0.1:4173/">Kimi dashboard</a>':'<a href="http://127.0.0.1:4181/">Baileys sending connection</a>'}</p></html>`));
app.get('/status', async (_req,res)=>{
  if(senderOnly)return res.json({baileys:sessions.baileys.state});
  const sender=await fetch('http://127.0.0.1:4181/status',{signal:AbortSignal.timeout(1500)}).then(r=>r.json()).catch(()=>({baileys:'Unavailable'}));
  res.json({baileys:sender.baileys,openwa:sessions.openwa.state,monitored:true});
});
app.post('/kimi/alias',async(req,res)=>{
  const hash=value=>createHash('sha256').update(value).digest();
  if(!senderOnly||!process.env.OPENWA_TOKEN||!timingSafeEqual(hash(req.get('authorization')||''),hash('Bearer '+process.env.OPENWA_TOKEN)))return res.sendStatus(403);
  const jid=req.body?.jid;
  if(!/^\d+@(lid|s\.whatsapp\.net)$/.test(jid))return res.sendStatus(400);
  const mapping=baileySocket?.signalRepository?.lidMapping;
  const alias=jid.endsWith('@lid')?await mapping?.getPNForLID(jid):await mapping?.getLIDForPN(jid);
  res.json({alias:alias||known(jid)||null});
});
async function lookupAlias(jid){
  const saved=known(jid);
  if(saved)return saved;
  try{
    const response=await fetch('http://127.0.0.1:4181/kimi/alias',{method:'POST',headers:{Authorization:'Bearer '+process.env.OPENWA_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({jid}),signal:AbortSignal.timeout(3000)});
    return response.ok?(await response.json()).alias:null;
  }catch{return null;}
}
app.post('/kimi/check-replies',async(req,res)=>{
  const hash=value=>createHash('sha256').update(value).digest();
  if(!process.env.OPENWA_TOKEN||!timingSafeEqual(hash(req.get('authorization')||''),hash('Bearer '+process.env.OPENWA_TOKEN)))return res.sendStatus(403);
  if(!checkHistory||sessions.openwa.state!=='Connected')return res.sendStatus(503);
  try{res.json(await checkHistory());}catch{res.sendStatus(502);}
});
async function qrFor(session, text){
  session.state = 'Ready to scan';
  session.qr = text.startsWith('data:image/') ? text : await QRCode.toDataURL(text);
}
function status(session, state) { session.state = state; session.qr = ''; }
async function startBaileys(){
  const session = sessions.baileys;
  const { state, saveCreds } = await useMultiFileAuthState('./private-baileys-sender-'+generation);
  const socket = makeWASocket({ auth: state, markOnlineOnConnect: false, syncFullHistory: false });
  socket.ev.on('creds.update', saveCreds);
  if(backup){
    const ingest=async({messages})=>{
      if(socket.user?.id?.split('@')[0].split(':')[0]!==account)return;
      for(const item of messages){
        const m=readBackup(item,normalizeMessageContent);
        if(!m)continue;
        if(m.from.endsWith('@lid')){
          m.from=known(m.from)||await socket.signalRepository?.lidMapping?.getPNForLID(m.from).catch(()=>null);
          if(!m.from)continue;
        }
        backup.save(m);
      }
    };
    for(const event of ['messages.upsert','messaging-history.set'])socket.ev.on(event,data=>void ingest(data).catch(()=>console.warn('Inbox backup delayed')));
  }
  socket.ev.on('connection.update', update => {
    if (update.qr) void qrFor(session, update.qr);
    if (update.connection === 'open'){
      const phone = socket.user?.id?.split('@')[0].split(':')[0];
      if (phone !== account){status(session,'Linked account does not match');socket.end(undefined);return;}
      baileySocket = socket;
      status(session,'Connected');
    }
    if (update.connection === 'close' && session.state !== 'Linked account does not match'){
      baileySocket = undefined;
      const code = update.lastDisconnect?.error?.output?.statusCode;
      status(session, code === DisconnectReason.loggedOut ? 'Session logged out' : 'Reconnecting ('+String(code??'network')+')');
      if(code===DisconnectReason.loggedOut){
        generation++;
        writeFileSync(authPointer,String(generation));
      }
      setTimeout(()=>startBaileys().catch(()=>status(session,'Startup failed')),3000);
    }
  });
}
async function startOpenWA(){
  const {create,ev}=await import('@open-wa/wa-automate');
  const session = sessions.openwa;
  ev.on('launch.auth.qr.generated', event => {
    if (event.details?.qr) void qrFor(session,event.details.qr);
  });
  const client = await create({
    sessionId:process.env.KIMI_OPENWA_SESSION||'kimi-inbox-pilot', headless:true, useChrome:true,
    executablePath:process.env.KIMI_CHROME, qrTimeout:0, authTimeout:0, logQR:false
  });
  const host = await client.getHostNumber();
  if (String(host).replace(/[^0-9]/g,'') !== account){
    status(session,'Linked account does not match');
    await client.stop();
    return;
  }
  existingChat=phone=>client.evaluate(async jid=>{
    if(await window.WAPI.getState()!=='CONNECTED')throw Error('Disconnected');
    const chat=await window.WAPI.getChat(jid);
    if(chat===null||chat===undefined||chat===false)return false;
    if(chat?.id?._serialized)return true;
    throw Error('Unrecognized chat result');
  },phone.slice(1)+'@c.us');
  const opened = new Map();
  if(process.env.CONTACTED_BATCH_FILE){
    const db=new DatabaseSync(join(process.env.KIMI_DATA,'internal.sqlite'),{readOnly:true});
    for(const row of db.prepare("SELECT phone,ts FROM messages WHERE actor='opening' AND state='accepted'").all()){
      if(testNumbers.has(row.phone))opened.set(row.phone,Date.parse(row.ts));
    }
    db.close();
  }
  const latestOpening = Math.max(...opened.values());
  let activeScan;
  checkHistory=()=>activeScan??=scanOpenWA(client,archive,testNumbers,process.env.OPENWA_TOKEN,account)
    .finally(()=>{activeScan=undefined;});
  if(process.env.OPENWA_TOKEN) await attachKimiInbox(client,{
    url:'http://127.0.0.1:4174/hooks/openwa',token:process.env.OPENWA_TOKEN,
    database:'./private-inbox.sqlite',
    allowPhone: phone => testNumbers.has(phone),
    acceptUnresolved: testNumbers.size>0,
    allowMessage: (message,phone) => {
      if(!process.env.CONTACTED_BATCH_FILE)return true;
      const timestamp=Number(message.timestamp??message.t);
      const millis=timestamp<1e12?timestamp*1000:timestamp;
      const opening=phone?Date.parse(archive.prepare("SELECT ts FROM messages WHERE phone=? AND actor='opening' AND state='accepted'").get(phone)?.ts):latestOpening;
      return Number.isFinite(millis)&&Number.isFinite(opening)&&millis>=Math.floor(opening/1000)*1000;
    },
    resolvePhone: async jid=>{
      const saved=known(jid);
      if(saved)return saved;
      if(/^\d+@lid$/.test(jid)){
        const direct=await client.evaluate(async id=>{
          const pn=await window.WAPI.lidToPnSync?.(id);
          return typeof pn==='string'?pn:pn?._serialized;
        },jid).catch(()=>null);
        if(/^\d+@(c\.us|s\.whatsapp\.net)$/.test(direct))return direct;
      }
      return lookupAlias(jid);
    }
  });
  status(session,'Connected');
  let failures=0,probing=false;
  const probe=setInterval(async()=>{
    if(probing||session.qr)return;
    probing=true;
    try{
      const state=await Promise.race([client.evaluate(()=>window.WAPI.getState()),new Promise((_,reject)=>setTimeout(()=>reject(Error('timeout')),10000))]);
      if(state!=='CONNECTED')throw Error('WhatsApp unavailable');
      failures=0;
      status(session,'Connected');
    }catch{
      failures++;
      status(session,'Reconnecting');
      if(failures===3){
        await Promise.race([client.refresh().catch(()=>{}),new Promise(resolve=>setTimeout(resolve,30000))]);
      }
      if(failures>=6&&!session.qr){
        clearInterval(probe);
        setTimeout(()=>process.exit(1),8000);
        await client.stop().catch(()=>{});
        process.exit(1);
      }
    }finally{probing=false;}
  },15000);
  if(opened.size)void checkHistory().catch(()=>{});
}
app.listen(port,'127.0.0.1',()=>{
  if(senderOnly){
    void startBaileys().catch(()=>status(sessions.baileys,'Startup failed'));
    return;
  }
  if(process.env.PILOT_LOCAL==='1'&&process.env.KIMI_SUPERVISED!=='1'){
    const inboxPath=fileURLToPath(new URL('../../outputs/Kimi/app.mjs',import.meta.url));
    const inbox=spawn(process.execPath,[inboxPath],{env:process.env,stdio:'inherit',windowsHide:true});
    process.once('exit',()=>inbox.kill());
    inbox.once('exit',code=>console.log('Pilot inbox exited with status '+code));
  }
  void startOpenWA().catch(()=>{status(sessions.openwa,'Startup failed');setTimeout(()=>process.exit(1),20000);});
});
