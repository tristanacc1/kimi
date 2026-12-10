import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync,writeFileSync,unlinkSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {adapters} from './adapters.mjs';
import {mountKimiSend} from './baileys-route.mjs';

test('pilot authenticates, filters duplicate rows, sends only to test number and verifies Sheet lookup',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'kimi-test-')),file=join(dir,'fixture.json');
 const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
 writeFileSync(file,JSON.stringify({client_email:'fixture@example.invalid',private_key:privateKey.export({type:'pkcs8',format:'pem'})}));
 const phone='+628111111111',ts='2026-12-04T12:00:00.000Z',log=[],sent=[],headers=['Name','Whatsapp','Kimi Eligible','Contacted At'];
 const original=globalThis.fetch;
 globalThis.fetch=async(url,opts)=>{
   const u=decodeURIComponent(url);let value;
   if(u==='https://oauth2.googleapis.com/token')value={access_token:'fixture-token',expires_in:3600};
   else if(u==='https://gateway.invalid/send'){sent.push(JSON.parse(opts.body));value={key:{id:'ack'}};}
   else{
     assert.equal(opts.headers.Authorization,'Bearer fixture-token');
     if(u.includes(':append')){log.push(...JSON.parse(opts.body).values);value={};}
     else if(u.includes('Kimi Contact Log'))value={values:[['WhatsApp','Contacted At'],...log]};
     else value={values:[headers,['A',phone,'Yes',log[0]?.[1]||''],['B','+628111111112','Yes'],['C','+628111111112','Yes']]};
   }
   return Response.json(value);
 };
 try{
   const io=adapters({MODE:'live',GOOGLE_KEY_FILE:file,BAILEYS_SEND_URL:'https://gateway.invalid/send',BAILEYS_TOKEN:'fixture',OPENWA_TOKEN:'fixture',OPERATOR_PASSWORD:'fixture',INTRODUCTION:'Kimi',TEST_NUMBERS:phone});
   assert.equal((await io.rows()).length,1);await assert.rejects(io.send('+628111111112','x','1'));
   assert.equal(await io.send(phone,'x','2'),'ack');assert.equal(sent.length,1);
   await io.mark(phone,ts);await io.mark(phone,ts);assert.deepEqual(log,[[phone,ts]]);
 }finally{globalThis.fetch=original;unlinkSync(file);rmdirSync(dir);}
});
test('Baileys route returns the socket acknowledgment and rejects incorrect auth',async()=>{
 let handler;const sends=[];
 const socket={sendMessage:async(to,content)=>{sends.push([to,content]);return {key:{id:'wa-id'}};}};
 mountKimiSend({post:(path,fn)=>handler=fn},()=>socket,'test');
 const res={sendStatus(code){this.code=code;},json(data){this.data=data;}};
 const body={to:'628111111111@s.whatsapp.net',text:'test'};
 await handler({get:()=>'Bearer wrong',body},res);assert.equal(res.code,403);
 await handler({get:()=>'Bearer test',body},res);assert.equal(res.data.messageId,'wa-id');assert.equal(sends.length,1);
});

