'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const crypto=require('crypto');
const outbox=require('../../api/lib/legal-signing/outbox');
const old=process.env.WOS_LEGAL_OUTBOX_KEY;process.env.WOS_LEGAL_OUTBOX_KEY=crypto.randomBytes(32).toString('hex');
test.after(()=>{if(old===undefined)delete process.env.WOS_LEGAL_OUTBOX_KEY;else process.env.WOS_LEGAL_OUTBOX_KEY=old;});
test('Encrypted mail is opaque and round trips without exposing signer details',()=>{
 const msg={to:'signer@example.com',subject:'Agreement signature',text:'Sensitive invitation token'};const cipher=outbox.encrypt(msg);assert.equal(cipher.includes('signer@'),false);assert.deepEqual(outbox.decrypt(cipher),msg);
});
test('Authenticated encryption fails closed on ciphertext tampering',()=>{
 const cipher=outbox.encrypt({to:'x@y.com'}),parts=cipher.split('.');parts[2]=Buffer.from('forged').toString('base64url');assert.throws(()=>outbox.decrypt(parts.join('.')));
});
test('Missing encryption key is rejected',()=>{const key=process.env.WOS_LEGAL_OUTBOX_KEY;delete process.env.WOS_LEGAL_OUTBOX_KEY;try{assert.throws(()=>outbox.encrypt({x:1}),/OUTBOX_ENCRYPTION_KEY_REQUIRED/);}finally{process.env.WOS_LEGAL_OUTBOX_KEY=key;}});
test('Enqueue uses encrypted body and does not store cleartext signer email',async()=>{
 const calls=[];const client={query:async(sql,params)=>{calls.push({sql,params});return {rows:[{id:'one'}]};}};
 await outbox.enqueue(client,{envelopeId:'env',messageType:'invitation',to:'p@example.com',subject:'Sign',text:'token',expiresAt:new Date('2030-01-01')});
 assert.equal(calls.length,1);assert.equal(calls[0].params[2].includes('p@example.com'),false);assert.deepEqual(outbox.decrypt(calls[0].params[2]),{to:'p@example.com',subject:'Sign',text:'token'});
});
test('Worker marks expired codes without sending',async()=>{const calls=[];const client={query:async(sql,params)=>{calls.push({sql,params});if(sql.includes('FOR UPDATE SKIP LOCKED'))return {rows:[{id:'expired',expires_at:new Date('2020-01-01')}]};return {rows:[]};}};let delivered=false;const r=await outbox.dispatch(client,{deliver:async()=>{delivered=true;}});assert.equal(delivered,false);assert.equal(r.expired,1);assert.ok(calls.some(x=>x.sql.includes("status='expired'")));});
test('Worker sends then deletes encrypted message payload',async()=>{let sent=0;const msg={to:'a@example.com',subject:'Sign',text:'Secret'};const calls=[];const client={query:async(sql,params)=>{calls.push({sql,params});if(sql.includes('FOR UPDATE SKIP LOCKED'))return {rows:[{id:'queued',encrypted_message:outbox.encrypt(msg),expires_at:new Date('2030-01-01')}]};return {rows:[]};}};const r=await outbox.dispatch(client,{deliver:async value=>{assert.deepEqual(value,msg);sent++;}});assert.equal(sent,1);assert.equal(r.sent,1);assert.ok(calls.some(x=>x.sql.includes("encrypted_message='delivered'")));});
