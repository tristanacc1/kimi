import {openBatches,queueBatch,batchState} from './batches.mjs';
import {startClickWorker} from './click-worker.mjs';
import http from 'node:http';
import {readFileSync,mkdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {timingSafeEqual,createHash,randomUUID} from 'node:crypto';
import {adapters} from './adapters.mjs';
import {createService} from './service.mjs';
const env=process.env,live=env.MODE==='live',home=fileURLToPath(new URL('.',import.meta.url));
const viewing=env.MODE==='dashboard';
const io=viewing?null:adapters(env),dir=env.KIMI_DATA||join(home,'data');
if(!viewing)mkdirSync(dir,{recursive:true});
const intro=env.INTRODUCTION||'Perkenalkan saya Kimi. Saya ingin berbicara dengan tim toko mengenai proyek kami. Apakah saya boleh menjelaskan lebih lanjut?';
const svc=createService(join(dir,viewing||io.localPilot?'internal.sqlite':live?'live.sqlite':'demo.sqlite'),io,intro,{readOnly:viewing});
if(!viewing){
  if(io.followThrough)svc.enrollContacted(await io.rows());
  await svc.recover();
  if((!live||io.localPilot)&&!io.followThrough)svc.importRows(await io.rows());
}
const batches=(viewing||io?.followThrough)?openBatches(join(dir,'internal.sqlite')):null;
const enrolled=p=>Boolean(batches?.prepare("SELECT 1 FROM batch_store WHERE phone=? AND state IN ('accepted','synced')").get(p));
if(io)io.enrolled=enrolled;
const allowed=p=>enrolled(p)||!live||env.OUTREACH_SCOPE==='production'||(env.TEST_NUMBERS||'').split(',').map(x=>x.trim()).includes(p);
const same=(a,b)=>timingSafeEqual(createHash('sha256').update(a||'').digest(),createHash('sha256').update(b||'').digest());
const host='127.0.0.1',port=Number(env.PORT||4173);
async function payload(req){let data='';for await(const b of req){data+=b;if(data.length>1048576)throw Error('Request too large');}return JSON.parse(data||'{}');}
let running=false,working=false,runMessage='';
let batchWorker=null;
async function outreach(){
  if(!running||working)return;
  working=true;
  try{
    svc.importRows(await io.rows());
    const next=svc.snapshot().stores.find(s=>s.eligible&&s.stage==='ready'&&!s.contacted&&allowed(s.phone));
    if(!next){running=false;runMessage='Eligible queue complete';return;}
    if(running){await svc.open(next.phone);await sync();}
  }catch(e){running=false;runMessage=e.message;}
  finally{working=false;}
}
let syncing=false;
async function sync(){if(syncing)return;syncing=true;try{await svc.sync();}finally{syncing=false;}}
const server=http.createServer(async(req,res)=>{
  const path=req.url.split('?')[0];
  function result(code,data){res.writeHead(code,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data));}
  try{
    if(path==='/hooks/checked-introductions'&&req.method==='POST'){
      if(!live||!io.followThrough||!same(req.headers.authorization,'Bearer '+env.OPENWA_TOKEN))return result(403,{error:'Introduction authorization failed'});
      return result(200,await svc.sendCheckedIntroductions(allowed));
    }
    if(path==='/hooks/verified-history'&&req.method==='POST'){
      if(!live||!env.OPENWA_TOKEN||!same(req.headers.authorization,'Bearer '+env.OPENWA_TOKEN))return result(403,{error:'History authorization failed'});
      const {phone,messages}=await payload(req);
      if(!allowed(phone)||!Array.isArray(messages))return result(400,{error:'Invalid chat'});
      return result(200,svc.reconcileHistory(phone,messages));
    }
    if(path==='/hooks/openwa'&&req.method==='POST'){
      if(!live||!same(req.headers.authorization,'Bearer '+env.OPENWA_TOKEN))return result(403,{error:'Webhook authorization failed'});
      const e=await payload(req),m=e.data||e;
      const from=typeof m.from==='string'?m.from:m.from?._serialized;
      if((e.event&&e.event!=='onMessage')||m.fromMe||m.id?.fromMe||m.isGroupMsg||!/^\d+@(c\.us|s\.whatsapp\.net)$/.test(from||''))return result(202,{ignored:true});
      const p='+'+from.split('@')[0];if(!allowed(p))return result(202,{ignored:true});
      const mid=typeof m.id==='string'?m.id:m.id?._serialized||m.id?.id;
      const historical=e.historical===true;
      const timestamp=Date.parse(m.timestamp);
      if(historical&&!Number.isFinite(timestamp))return result(400,{error:'Historical reply needs a valid timestamp'});
      svc.enqueue(p,mid,typeof m.body==='string'&&(!m.type||m.type==='chat')?m.body:'[Incoming '+(m.type||'attachment')+']',
        {historical,timestamp:Number.isFinite(timestamp)?new Date(timestamp).toISOString():undefined});
      if(!historical)await svc.drain(p);
      return result(200,{ok:true});
    }
    if(req.headers.host!=='localhost:'+port&&req.headers.host!==host+':'+port&&req.headers.host!==env.PUBLIC_HOST)return result(403,{error:'Unknown host'});
    if(!viewing&&(live||env.OPERATOR_PASSWORD)){
      const expect='Basic '+Buffer.from('operator:'+env.OPERATOR_PASSWORD).toString('base64');
      if(!same(req.headers.authorization,expect)){res.setHeader('WWW-Authenticate','Basic realm="Kimi operators"');return result(401,{error:'Operator login required'});}
    }
    if(req.method==='GET'&&path==='/'){res.setHeader('content-type','text/html; charset=utf-8');res.end(readFileSync(join(home,'index.html')));return;}
    if(req.method==='GET'&&path==='/api/sync-status'&&viewing){
      const state=await fetch('http://127.0.0.1:4182/status',{signal:AbortSignal.timeout(1500)}).then(r=>r.json()).catch(()=>null);
      return result(state?200:503,state||{error:'Sync offline'});
    }
    if(viewing&&path==='/api/batch'){
      if(req.method==='GET'){
        const job=batchState(batches);
        return result(200,job?{...job,processing:Boolean(batchWorker)}:null);
      }
      if(req.method!=='POST'||req.headers.host!==host+':'+port||req.headers.origin!=='http://'+host+':'+port||req.headers['x-kimi-action']!=='1')return result(403,{error:'Invalid batch request'});
      const {id,pic}=await payload(req);
      const job=queueBatch(batches,id,pic);
      if(job.state==='queued'&&!batchWorker){
        const worker=startClickWorker(job.id);
        batchWorker=worker;
        const clear=()=>{if(batchWorker===worker)batchWorker=null;};
        worker.once('error',clear);
        worker.once('exit',clear);
      }
      return result(200,job);
    }
    if(req.method==='GET'&&path==='/api/inbox')return result(200,{mode:viewing?'Outreach activity':live?(env.OUTREACH_SCOPE==='production'?'Production':'Internal pilot'):'Demo',readOnly:viewing,running,runMessage,...svc.snapshot()});
    if(['GET','POST'].includes(req.method)&&path==='/api/check-replies'){
      if(req.method==='POST'&&(req.headers['x-kimi-action']!=='1'||(req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host)))return result(403,{error:'Invalid request origin'});
      let connection='Demo',history=null;
      let introductions=null,senderOffline=false;
      if(viewing||live){
        try{
          const gateway=await fetch('http://127.0.0.1:4180/status',{signal:AbortSignal.timeout(2500)});
          const status=await gateway.json();
          connection=gateway.ok&&typeof status.openwa==='string'?status.openwa:'Unavailable';
        }catch{connection='Unavailable';}
        if(connection==='Connected'&&env.OPENWA_TOKEN){
          try{
            const scan=await fetch('http://127.0.0.1:4182/scan',{method:'POST',headers:{Authorization:'Bearer '+env.OPENWA_TOKEN},signal:AbortSignal.timeout(145000)});
            if(scan.ok)history=await scan.json();
          }catch{history=null;}
        }
      }
      if(req.method==='POST'&&connection==='Connected'&&history?.verified&&history.checked>0&&!history.failed){
        senderOffline=await fetch('http://127.0.0.1:4181/status',{signal:AbortSignal.timeout(2500)}).then(r=>r.json()).then(s=>s.baileys!=='Connected').catch(()=>true);
        if(senderOffline)return result(200,{connection,history,introductions,senderOffline,responded:svc.snapshot().stores.filter(s=>s.responded).length});
        if(viewing){
          try{
            const response=await fetch('http://127.0.0.1:4174/hooks/checked-introductions',{
              method:'POST',headers:{Authorization:'Bearer '+env.OPENWA_TOKEN},signal:AbortSignal.timeout(180000)
            });
            if(response.ok)introductions=await response.json();
          }catch{introductions=null;}
        }else if(io.followThrough)introductions=await svc.sendCheckedIntroductions(allowed);
      }
      return result(200,{connection,history,introductions,responded:svc.snapshot().stores.filter(s=>s.responded).length});
    }
    if(viewing)return result(405,{error:'This dashboard shows recorded outreach activity'});
    if(req.method!=='POST'||!path.startsWith('/api/'))return result(404,{error:'Unknown route'});
    if(req.headers['x-kimi-action']!=='1'||(req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host))return result(403,{error:'Invalid request origin'});
    const b=await payload(req),p=b.phone;
    if(io.followThrough&&['/api/start','/api/open','/api/import'].includes(path))return result(405,{error:'This batch already received an opening message'});
    if(path==='/api/start'){running=true;runMessage='';void outreach();}
    else if(path==='/api/pause'){running=false;runMessage='Outreach paused';}
    else if(path==='/api/import'){svc.importRows(await io.rows());}
    else if(path==='/api/sync'){await sync();}
    else{
      if(!svc.store(p))throw Error('Unknown store');
      switch(path){
      case '/api/open':
        if(!allowed(p))throw Error('Select an internal allowlisted number');
        if(live)svc.importRows(await io.rows());
        await svc.open(p);await sync();break;
      case '/api/demo':
        if(live)throw Error('Demo input disabled');svc.enqueue(p,randomUUID(),String(b.body||'').trim());await svc.drain(p);break;
      case '/api/manual':
        if(!allowed(p)||typeof b.id!=='string'||b.id.length>100)throw Error('Invalid send request');
        await svc.manual(p,b.body,b.id);break;
      case '/api/help-done':await svc.resolveHelp(p,b.through);break;
      case '/api/edit':await svc.edit(p,b.stage,b.owner||'',b.note||'',b.appointment||'');break;
      case '/api/reconcile':if(typeof b.accepted!=='boolean')throw Error('Select a delivery outcome');await svc.reconcile(p,b.id,b.accepted);await sync();break;
      default:return result(404,{error:'Unknown action'});
      }
    }
    result(200,{ok:true});
  }catch(e){result(400,{error:e.message});}
});
if(!viewing){
  setInterval(outreach,Math.max(10,Number(env.OUTREACH_INTERVAL_SECONDS)||60)*1000).unref();
  setInterval(()=>sync().catch(()=>{}),30000).unref();
}
server.listen(port,host,()=>console.log('Kimi '+(viewing?'outreach activity':live?'live gateway mode':'demo')+' at http://'+host+':'+port));


