import test from 'node:test';
import assert from 'node:assert/strict';
import {createService} from './service.mjs';
import {aliases,readBackup,backupQueue} from './inbox-sync.mjs';
import {attachKimiInbox} from './openwa-bridge.mjs';
const phone='+628111111111',allowed=new Set([phone]),pn=phone.slice(1)+'@s.whatsapp.net';
test('two gateways and a delayed history scan yield one reply and no sends',async()=>{
 const s=createService(':memory:',{},'Intro');
 s.enqueue(phone,'recovered:false_123@lid_ABC','Iya',{historical:true});
 const timestamp='2026-12-07T01:00:00.000Z';
 s.enqueue(phone,'false_123@lid_ABC','Iya',{historical:true,timestamp});
 s.enqueue(phone,'false_'+pn+'_ABC','Iya');
 await s.drain(phone);
 assert.equal(s.snapshot().messages.length,1);
 assert.equal(s.snapshot().messages[0].ts,timestamp);
 assert.equal(aliases(s.db,allowed).get('123@lid'),pn);
 assert.equal(aliases(s.db,new Set()).size,0);
});
test('backup rejects outgoing, unrelated and pre-opening messages, retries failed delivery',async()=>{
 const s=createService(':memory:',{},'Intro');
 s.enqueue(phone,'test','Hi',{historical:true});
 s.db.prepare("INSERT INTO messages VALUES('o',?,'opening','test','accepted','2026-12-04T00:00:00Z','x')").run(phone);
 const queue=backupQueue(':memory:',s.db,allowed,'test');
 const raw={key:{id:'abc',remoteJid:'123@lid',remoteJidAlt:pn},message:{conversation:'hello'},messageTimestamp:1800000000};
 const parsed=readBackup(raw,x=>x);
 assert.equal(parsed.from,pn);
 assert.equal(readBackup({...raw,key:{...raw.key,fromMe:true}},x=>x),undefined);
 queue.save({...parsed,id:'old',timestamp:1});queue.save({...parsed,id:'other',from:'123@s.whatsapp.net'});
 queue.save(parsed);queue.save(parsed);
 const orig=global.fetch;let calls=0;
 try{
  global.fetch=async(u,o)=>{calls++;assert.equal(JSON.parse(o.body).historical,true);return {ok:calls>1};};
  await queue.flush();await queue.flush();await queue.flush();assert.equal(calls,2);
 }finally{global.fetch=orig;}
});
test('OpenWA ignores encrypted placeholders and keeps original message time',async()=>{
 let handler,received;
 const orig=global.fetch;
 global.fetch=async(u,o)=>{received=JSON.parse(o.body);return {ok:true};};
 const close=await attachKimiInbox({onMessage:fn=>{handler=fn;}},{url:'https://example.invalid',token:'t',database:':memory:'});
 try{
  const m={id:'msg',from:pn,timestamp:1800000000};
  handler({...m,type:'ciphertext'});assert.equal(received,undefined);
  handler({...m,type:'chat',body:'ok'});
  assert.equal(received.data.timestamp,new Date(m.timestamp*1000).toISOString());
  assert.equal(received.data.body,'ok');
 }finally{close();global.fetch=orig;}
});
