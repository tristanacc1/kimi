import test from 'node:test';
import assert from 'node:assert/strict';
import {createService} from './service.mjs';
const p='+628111111111',intro='Perkenalkan saya Kimi.';
function fixture(options={}){
 const sent=[],marked=[];
 const io={send:async(p,b,id)=>{sent.push(b);return id;},mark:async(...args)=>marked.push(args),...options};
 const s=createService(':memory:',io,intro);
 s.importRows([{phone:p,name:'Contoh',eligible:true}]);
 return {s,sent,marked,input:async(body,id=crypto.randomUUID())=>{s.enqueue(p,id,body);await s.drain(p);}};
}
test('two sends, duplicate webhook, immediate handoff, human response',async()=>{
 const {s,sent,marked,input}=fixture();await s.open(p);await s.sync();
 assert.equal(sent[0],'halo apakah ini benar dari toko Contoh?');assert.equal(marked.length,1);assert.ok(s.store(p).contacted);
 await input('Iya, betul!','a');await input('Iya','a');assert.equal(s.store(p).stage,'reply');
 await input('Apa maksudnya?');await input('Halo?');assert.equal(s.store(p).stage,'live');assert.deepEqual(sent,[sent[0],intro]);
 await s.manual(p,'Halo dari tim','manual1');await s.manual(p,'Halo dari tim','manual1');assert.equal(sent.length,3);
});
test('unclear confirmation and wrong number',async()=>{for(const [body,stage] of [['Siapa ini?','review'],['salah nomor','wrong_number']]){const {s,sent,input}=fixture();await s.open(p);await input(body);assert.equal(s.store(p).stage,stage);assert.equal(sent.length,1);}});
test('opt out persists across import and blocks operator',async()=>{const {s,input}=fixture();await s.open(p);await input('jangan hubungi kami');s.importRows([{phone:p,name:'Contoh',eligible:true}]);await assert.rejects(s.open(p));await assert.rejects(s.manual(p,'x','m'));assert.equal(s.store(p).stage,'opted_out');});
test('repeat opening and failed sheet sync retry independently',async()=>{let n=0;const {s,sent}=fixture({mark:async()=>{if(n++===0)throw Error();}});await Promise.allSettled([s.open(p),s.open(p)]);await s.sync();assert.equal(s.store(p).sync,'retry');await s.sync();assert.equal(s.store(p).sync,'synced');assert.equal(sent.length,1);});
test('unknown acceptance enters review and only verified sends mark Sheet',async()=>{const {s}=fixture({send:async()=>{throw Error();}});await assert.rejects(s.open(p));assert.equal(s.store(p).contacted,null);assert.equal(s.store(p).stage,'review');await assert.rejects(s.open(p));await s.reconcile(p,s.snapshot().messages[0].id,true);assert.ok(s.store(p).contacted);await s.sync();assert.equal(s.store(p).sync,'synced');});
test('takeover ahead of a confirmation prevents introduction',async()=>{const {s,sent,input}=fixture();await s.open(p);await s.edit(p,'live','Team','','');await input('iya');assert.equal(sent.length,1);});
test('already contacted import and withdrawn eligibility block opening',async()=>{const {s}=fixture();s.importRows([]);await assert.rejects(s.open(p));s.importRows([{phone:p,name:'Contoh',eligible:true,contacted:'2026-01-01'}]);await assert.rejects(s.open(p));});

test('dashboard flags only post-introduction actions and tracks messages handled',async()=>{
 const {s,input}=fixture();
 const row=()=>s.snapshot().stores[0];
 assert.equal(row().responded,false);
 await s.open(p);
 await input('iya','identity');
 assert.equal(row().responded,true);
 assert.equal(row().help_count,0);
 await input('Oke');
 assert.equal(row().interest,'unclear');
 assert.equal(row().help_count,0);
 await input('Saya tertarik, berapa biayanya?','interest');
 await input('Saya tertarik, berapa biayanya?','interest');
 assert.equal(row().interest,'interested');
 assert.equal(row().has_question,true);
 assert.equal(row().help_count,1);
 const seen=s.snapshot().messages.at(-1).sequence;
 await input('Kapan mulai?');
 await s.resolveHelp(p,seen);
 assert.equal(row().help_count,1);
 await s.manual(p,'Halo dari tim','operator-reply');
 assert.equal(row().help_count,0);
 await input('Bagaimana cara ikut?');
 assert.equal(row().help_count,1);
});

test('a decline closes live chat without creating a help item',async()=>{
 const {s,input}=fixture();
 await s.open(p);
 await input('iya');
 await input('Maaf, kami tidak tertarik.');
 assert.equal(s.snapshot().stores[0].interest,'declined');
 assert.equal(s.snapshot().stores[0].stage,'rejected');
 assert.equal(s.snapshot().stores[0].help_count,0);
});

test('an already-contacted batch can continue without another opening',async()=>{
 const {s,input,sent}=fixture();
 assert.throws(()=>s.enrollContacted([{phone:p}]),/recorded opening/);
 await s.open(p);
 s.db.prepare("UPDATE stores SET stage='contacted',eligible=0 WHERE phone=?").run(p);
 s.enrollContacted([{phone:p}]);
 await assert.rejects(s.open(p));
 await input('iya');
 s.enrollContacted([{phone:p}]);
 await input('Berapa kompensasinya?');
 assert.equal(s.store(p).stage,'live');
 assert.equal(s.snapshot().stores[0].help_count,1);
 assert.equal(sent.length,2);
 assert.equal(sent[1],intro);
});

test('history recovery records a reply without sending an introduction',async()=>{
 const {s,sent}=fixture();
 await s.open(p);
 const timestamp='2026-12-04T10:04:12.000Z';
 s.enqueue(p,'replayed-yes','Iya',{historical:true,timestamp});
 s.enqueue(p,'replayed-yes','Iya');
 await s.drain(p);
 assert.equal(s.store(p).stage,'review');
 assert.equal(s.snapshot().stores[0].responded,true);
 assert.equal(s.snapshot().messages.find(m=>m.actor==='store').ts,timestamp);
 assert.equal(sent.length,1);
});

test('check replies introduces Kimi once for recovered confirmations',async()=>{
 for(const reply of ['ya','Ya betul','ya btul','Benar, ada apa, kak?','Hallo, iya ka','selamat sore ka benar ka ada yang bisa kami bantu?','betul kk']){
   const {s,sent}=fixture();
   await s.open(p);
   s.enqueue(p,'confirmed',reply,{historical:true,timestamp:'2026-12-04T10:08:43.000Z'});
   s.enqueue(p,'notice','[Incoming notification_template]',{historical:true,timestamp:'2026-12-04T10:09:00.000Z'});
   assert.deepEqual(await s.sendCheckedIntroductions(()=>true),{sent:1,failed:0},reply);
   assert.deepEqual(await s.sendCheckedIntroductions(()=>true),{sent:0,failed:0});
   assert.equal(sent.length,2);
 }
});


test('declines close review and live chats on recovery and history sync',async()=>{
 for(const body of ['Maaf, tidak bisa','mohon maaf tidak dulu ka','kami tidak tertarik']){
  const {s,sent}=fixture();await s.open(p);
  s.enqueue(p,'no',body,{historical:true});
  assert.equal(s.store(p).stage,'rejected');
  s.db.prepare("UPDATE stores SET stage='live' WHERE phone=?").run(p);
  await s.recover();
  assert.equal(s.store(p).stage,'rejected');
  s.enqueue(p,'late','iya',{historical:true});
  await s.sendCheckedIntroductions(()=>true);
  assert.equal(s.store(p).stage,'rejected');
  assert.equal(sent.length,1);
  assert.equal(s.snapshot().stores[0].help_count,0);
 }
});
