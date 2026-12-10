import test from 'node:test';
import assert from 'node:assert/strict';
import {createService} from './service.mjs';
import {readChat,verifiedMessages} from './history.mjs';
const phone='+628111111111',jid=phone.slice(1)+'@c.us';
const opening={body:'Halo Toko?',ts:'2026-12-04T10:00:00.000Z'};
const t=Date.parse(opening.ts)/1000;
const message=(out,id,ts,body)=>({out,id:out+'_123@lid_'+id,type:'chat',body,ts});
const first=message(true,'A',t-1,opening.body),yes=message(false,'B',t+1,'iya bener kak');
test('cached preview, stale newest item and ciphertext cannot pass a full check',()=>{
 for(const batch of [{items:[yes]},{items:[first,yes],latest:t+4},{items:[first,{...yes,type:'ciphertext'}]}]){
   assert.throws(()=>verifiedMessages(opening,batch));
 }
 assert.deepEqual(verifiedMessages(opening,{items:[yes,first],latest:t+1}),[first,yes]);
});
test('history loads earlier messages by direct phone lookup without any sender connection',async()=>{
 const models=[{t:t+1}],chat={id:{_serialized:'123@lid'},msgs:{_models:models,msgLoadState:{}}};
 const previous=global.window;
 global.window={WAPI:{getHostNumber:()=> '1234',getState:()=> 'CONNECTED',getChat:key=>key===jid?chat:null,
   getAllMessagesInChat:key=>key==='123@lid'?[first,yes].map(m=>({...m,fromMe:m.out,timestamp:m.ts})):[]},
   require:()=>({loadEarlierMsgs:async options=>{assert.equal(options.msgCollection,chat.msgs);models.unshift({t:t-1});chat.msgs.msgLoadState.noEarlierMsgs=true;}})};
 try{
   const raw=await readChat({jid,since:t-90,account:'1234'});
   assert.deepEqual(verifiedMessages(opening,raw),[first,yes]);
   await assert.rejects(readChat({jid,since:t-90,account:'wrong'}));
 }finally{global.window=previous;}
});
test('verified replay corrects arrival times, records operator messages and never sends',async()=>{
 const sent=[];
 const svc=createService(':memory:',{send:async(p,b)=>{sent.push(b);return 'A';}},'Introduction');
 svc.importRows([{phone,name:'Toko',eligible:true}]);
 await svc.open(phone);
 svc.db.prepare("UPDATE messages SET ts=?,body=? WHERE actor='opening'").run(opening.ts,opening.body);
 svc.enqueue(phone,'recovered:'+yes.id,yes.body,{historical:true});
 const batch=[first,yes,message(true,'C',t+5,'Hi from Desktop'),message(false,'D',t+7,'Hi')];
 assert.deepEqual(svc.reconcileHistory(phone,batch),{verified:true,imported:1});
 assert.deepEqual(svc.reconcileHistory(phone,batch),{verified:true,imported:0});
 assert.equal(svc.reconcileHistory(phone,batch.slice(0,3)).verified,false);
 assert.equal(svc.snapshot().messages[1].ts,new Date(yes.ts*1000).toISOString());
 assert.equal(svc.snapshot().messages.length,4);
 assert.equal(svc.store(phone).stage,'live');
 await svc.sendCheckedIntroductions(()=>true);
 assert.equal(sent.length,1);
});
