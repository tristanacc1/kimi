import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join,delimiter} from 'node:path';
import {createConnection} from 'node:net';

const outputs=fileURLToPath(new URL('.',import.meta.url));
const gateway=join(outputs,'..','work','kimi-gateways');
const database=join(gateway,'private-pilot');
if(!existsSync(join(database,'internal.sqlite')))throw Error('Kimi store history was not found.');
function listening(port){
  return new Promise(resolve=>{
    const socket=createConnection({host:'127.0.0.1',port});
    socket.once('connect',()=>{socket.destroy();resolve(true);});
    socket.once('error',()=>resolve(false));
  });
}
function launch(script,env,args=[]){
  const child=spawn(process.execPath,['--env-file=private-stores.env',script,...args],{
    cwd:gateway,env:{...process.env,...env},detached:true,windowsHide:true,stdio:'ignore'
  });
  child.unref();return child;
}

import {refreshNumbers} from './Kimi/batches.mjs';
import http from 'node:http';
import {timingSafeEqual,createHash} from 'node:crypto';
import {scanOpenWA} from './Kimi/history.mjs';
import {createRequire} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {aliases} from './Kimi/inbox-sync.mjs';
import {attachKimiInbox} from './Kimi/openwa-bridge.mjs';
if(!process.argv.includes('--watch')){
  if(!await listening(4182))launch(fileURLToPath(import.meta.url),{},['--watch']);
  for(let i=0;i<60&&!await listening(4173);i++)await new Promise(resolve=>setTimeout(resolve,250));
  if(!await listening(4173))throw Error('Kimi dashboard failed to start.');
  console.log('Kimi dashboard is ready on http://127.0.0.1:4173/');
}else{
  const state={openwa:'Starting',baileys:'Starting',lastCheck:null,checked:0,failed:0,scanning:false};
  const monitor=http.createServer(async(req,res)=>{
    if(req.url==='/scan'&&req.method==='POST'&&req.headers.host==='127.0.0.1:4182'){
      const hash=v=>createHash('sha256').update(v).digest();
      if(!token||!timingSafeEqual(hash(req.headers.authorization||''),hash('Bearer '+token)))return res.writeHead(403).end();
      const result=await scan();
      return res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(result));
    }
    if(req.url!=='/status'||req.headers.host!=='127.0.0.1:4182')return res.writeHead(404).end();
    res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(state));
  });
  monitor.on('error',e=>process.exit(e.code==='EADDRINUSE'?0:1));
  await new Promise(resolve=>monitor.listen(4182,'127.0.0.1',resolve));
  const toolsPath=join(gateway,'..','zstd','zstd-v1.5.7-win64')+delimiter+process.env.PATH;
  const workers=new Map(),retry=new Map();
  async function ensure(port,script,env){
    if(await listening(port)||workers.has(port)||Date.now()<(retry.get(port)||0))return;
    const child=launch(script,env);
    workers.set(port,child);
    const started=Date.now();
    child.once('exit',()=>{
      workers.delete(port);
      retry.set(port,Date.now()+(Date.now()-started<60000?30000:5000));
    });
  }
  const token=process.env.OPENWA_TOKEN,allowed=new Set(process.env.TEST_NUMBERS.split(',').map(n=>n.trim()));
  const db=new DatabaseSync(join(database,'internal.sqlite'),{readOnly:true});
  let legacy,active=false,nextScan=0;
  async function status(port){
    try{return await (await fetch('http://127.0.0.1:'+port+'/status',{signal:AbortSignal.timeout(3500)})).json();}catch{return {};}
  }
  let currentScan;
  function scan(){
    return currentScan??=runScan().finally(()=>{currentScan=undefined;});
  }
  async function runScan(){
    refreshNumbers(db,allowed);
    state.scanning=true;
    try{
      const inbox=await status(4180);
      if(inbox.openwa!=='Connected')throw Error('Offline');
      let result;
      if(inbox.monitored){
        const r=await fetch('http://127.0.0.1:4180/kimi/check-replies',{method:'POST',headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(140000)});
        if(!r.ok)throw Error('Scan failed');
        result=await r.json();
      }else{
        // Preserve an already-linked, pre-upgrade OpenWA process until its next restart.
        const port=Number(process.env.KIMI_LEGACY_OPENWA_PORT);
        if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Upgrade required');
        const pup=createRequire(join(gateway,'pair.mjs'))('puppeteer-core');
        const browser=await pup.connect({browserURL:'http://127.0.0.1:'+port,protocolTimeout:18000});
        try{
          const page=(await browser.pages()).find(p=>p.url().startsWith('https://web.whatsapp.com/'));
          if(!page)throw Error('OpenWA session unavailable');
          result=await scanOpenWA(page,db,allowed,token,process.env.KIMI_ACCOUNT);
        }finally{await browser.disconnect();}
      }
      if(!result.verified||result.checked+result.failed!==allowed.size)throw Error('Incomplete scan');
      Object.assign(state,result);
      if(result.checked>0&&!result.failed)state.lastCheck=Date.now();
      return result;
    }catch{
      const result={checked:0,failed:allowed.size,received:0,imported:0,verified:false,missing:[]};
      Object.assign(state,result);
      return result;
    }finally{state.scanning=false;}
  }
  async function tick(){
    if(active)return;
    active=true;
    try{
      for(const [PORT,MODE] of [['4173','dashboard'],['4174','live']])await ensure(Number(PORT),join(outputs,'Kimi','app.mjs'),{MODE,PORT,KIMI_DATA:database});
      await ensure(4181,'pair.mjs',{KIMI_SENDER_ONLY:'1',PATH:toolsPath});
      await ensure(4180,'pair.mjs',{KIMI_SUPERVISED:'1',KIMI_SENDER_ONLY:'0',KIMI_CHROME:'C:/Program Files/Google/Chrome/Application/chrome.exe',KIMI_OPENWA_SESSION:'kimi-inbox-reconnected',PATH:toolsPath});
      const [inbox,sender]=await Promise.all([status(4180),status(4181)]);
      state.openwa=inbox.openwa||'Unavailable';
      state.baileys=sender.baileys||'Unavailable';
      if(inbox.openwa&&!inbox.monitored&&!legacy){
        legacy=await attachKimiInbox(null,{url:'http://127.0.0.1:4174/hooks/openwa',token,database:join(gateway,'private-inbox.sqlite'),allowPhone:p=>allowed.has(p),
          resolvePhone:async jid=>{
            const saved=aliases(db,allowed).get(jid);
            if(saved)return saved;
            const r=await fetch('http://127.0.0.1:4181/kimi/alias',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({jid}),signal:AbortSignal.timeout(3000)});
            return r.ok?(await r.json()).alias:null;
          }});
      }
      if(inbox.monitored&&legacy){legacy();legacy=null;}
      if(state.openwa==='Connected'&&Date.now()>=nextScan&&!state.scanning){
        nextScan=Date.now()+30000;
        void scan();
      }
      if(state.openwa!=='Connected')nextScan=0;
    }finally{active=false;}
  }
  setInterval(()=>void tick().catch(()=>{}),5000);
  await tick();
}
