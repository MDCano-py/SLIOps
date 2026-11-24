'use strict';
const crypto=require('node:crypto');
const {fail}=require('./core');
function key(){const k=String(process.env.WOS_LEGAL_OUTBOX_KEY||'');if(!/^[0-9a-f]{64}$/i.test(k))fail(503,'OUTBOX_ENCRYPTION_KEY_REQUIRED');return Buffer.from(k,'hex');}
function encrypt(message){const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key(),iv);const value=Buffer.from(JSON.stringify(message),'utf8');const encrypted=Buffer.concat([cipher.update(value),cipher.final()]);return [iv.toString('base64url'),cipher.getAuthTag().toString('base64url'),encrypted.toString('base64url')].join('.');}
function decrypt(enc){const parts=String(enc||'').split('.');if(parts.length!==3)throw Error('Invalid encrypted legal message');const [iv,tag,value]=parts.map(v=>Buffer.from(v,'base64url'));const dec=crypto.createDecipheriv('aes-256-gcm',key(),iv);dec.setAuthTag(tag);return JSON.parse(Buffer.concat([dec.update(value),dec.final()]).toString('utf8'));}
async function enqueue(client,{envelopeId,messageType,to,subject,text,expiresAt=null}){const q=await client.query(`INSERT INTO wos_legal_mail_outbox(envelope_id,message_type,encrypted_message,expires_at)
 VALUES($1,$2,$3,$4) RETURNING id`,[envelopeId,messageType,encrypt({to,subject,text}),expiresAt]);return q.rows[0].id;}
async function dispatch(client,{deliver}){let examined=0,sent=0,failed=0,expired=0;
 await client.query('BEGIN');try{
  const r=await client.query(`SELECT * FROM wos_legal_mail_outbox WHERE status='pending' AND next_attempt_at<=now()
  ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 10`);
  for(const row of r.rows){examined++;
   if(row.expires_at&&Date.now()>=+new Date(row.expires_at)){
     await client.query("UPDATE wos_legal_mail_outbox SET status='expired',encrypted_message='expired' WHERE id=$1",[row.id]);expired++;continue;
   }
   try{await deliver(decrypt(row.encrypted_message));await client.query("UPDATE wos_legal_mail_outbox SET status='sent',sent_at=now(),encrypted_message='delivered',last_error_code=NULL WHERE id=$1",[row.id]);sent++;}
   catch(error){const attempts=row.attempts+1;const state=attempts>=8?'failed':'pending';const delay=Math.min(3600,Math.pow(2,Math.min(10,attempts))*15);
     await client.query(`UPDATE wos_legal_mail_outbox SET attempts=$2,status=$3,last_error_code=$4,next_attempt_at=now()+($5||' seconds')::interval
       WHERE id=$1`,[row.id,attempts,state,String(error.code||'DELIVERY_FAILED').slice(0,80),String(delay)]);failed++;}
  }
  await client.query('COMMIT');return {examined,sent,failed,expired};
 }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}}
module.exports={encrypt,decrypt,enqueue,dispatch,requireKey:key};
