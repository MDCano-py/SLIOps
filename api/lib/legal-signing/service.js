'use strict';
const crypto=require('node:crypto');
const {Pool}=require('pg');
const {resolvePgSsl}=require('../hub/db/pg-ssl');
const storage=require('../storage');
const {requireMailConfigured}=require('./mail');
const outbox=require('./outbox');
const {buildExecutedPdf}=require('./pdf');
const {scanPdf}=require('./scanner');
const core=require('./core');
let pool;
function db() {if(!process.env.DATABASE_URL)core.fail(503,'DATABASE_NOT_CONFIGURED');return pool||(pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:resolvePgSsl(process.env.DATABASE_URL)}));}
function requireReady() {
  if((process.env.WOS_LEGAL_SIGNING_ENABLED||'').toLowerCase()!=='true') core.fail(503,'LEGAL_SIGNING_DISABLED');
  if(!storage.isConfigured())core.fail(503,'PRIVATE_STORAGE_UNAVAILABLE');
  if((process.env.NODE_ENV==='production'||process.env.NODE_ENV==='staging')&&storage.getStorageConfig().driver!=='s3')core.fail(503,'S3_REQUIRED');
  if(!process.env.WOS_LEGAL_OTP_PEPPER||process.env.WOS_LEGAL_OTP_PEPPER.length<32)core.fail(503,'OTP_PEPPER_MISSING');
  core.currentTrustedKey(); // fail closed unless signer key is pinned by independent trust directory
}
function requireMail() {requireMailConfigured();}
async function tx(fn) {const client=await db().connect();try{await client.query('BEGIN');const r=await fn(client);await client.query('COMMIT');return r;}catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}}
async function row(c,id) {const r=await c.query('SELECT * FROM wos_legal_envelopes WHERE id=$1 FOR UPDATE',[id]);if(!r.rowCount)core.fail(404,'ENVELOPE_NOT_FOUND');return r.rows[0];}
async function append(c,id,type,actor,details={}) {
 const last=(await c.query('SELECT seq,event_hash FROM wos_legal_events WHERE envelope_id=$1 ORDER BY seq DESC LIMIT 1',[id])).rows[0];
 const at=new Date().toISOString();const item={seq:(last?.seq||0)+1,event_type:type,actor_email:actor||null,occurred_at:at,details};
 const hash=core.eventDigest(last?.event_hash,item);
 await c.query(`INSERT INTO wos_legal_events(envelope_id,seq,event_type,actor_email,occurred_at,details,previous_hash,event_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[id,item.seq,type,actor||null,at,details,last?.event_hash||null,hash]);
 return hash;
}
const legalKey=(id,file)=>`archive/legal/${id}/${file}`;
async function getPdf(key,digest){const item=await storage.getObject({key});const bytes=Buffer.from(item.body);if(core.sha256(bytes)!==digest)core.fail(409,'SOURCE_PDF_INTEGRITY_FAILURE');return bytes;}
function isLegal(ctx) {const p=ctx.permissions||[];const r=ctx.roleKeys||[];return !!ctx.actorEmail&&(p.includes('admin')||p.includes('hub_admin')||(p.includes('edit_vendor_workflow')&&r.includes('legal')));}
function isOperator(ctx){const p=ctx.permissions||[];return !!ctx.actorEmail&&(isLegal(ctx)||p.includes('edit_vendor_workflow'));}
function publicStatus(env,s) {return {title:env.title,doc_type:env.doc_type,document_version:env.document_version,original_sha256:env.original_sha256,envelope_status:env.status,signer_name:s.signer_name,signer_email:s.signer_email,organization:s.organization,capacity:s.capacity,signer_status:s.status,otp_verified:false,expires_at:s.token_expires_at,consent_version:core.CONSENT_VERSION,consent_text:core.CONSENT,disclosure_text:core.DISCLOSURE,intent_text:core.INTENT};}
function trustedIp(req){ // no X-Forwarded-For; only direct peer unless trusted proxy is explicitly implemented
 return String(req.socket?.remoteAddress || req.ip || '').slice(0,80);
}
async function getAccess(c,token){const hash=core.digestToken(token);const q=await c.query(`SELECT s.*,e.title,e.doc_type,e.document_version,e.original_sha256,e.original_object_key,e.status AS envelope_status,e.final_object_key,e.final_sha256,e.source_ref FROM wos_legal_signers s JOIN wos_legal_envelopes e ON e.id=s.envelope_id WHERE s.access_token_hash=$1`,[hash]);const s=q.rows[0];if(!s||!s.token_expires_at||Date.now()>=new Date(s.token_expires_at).getTime())core.fail(404,'LINK_INVALID_OR_EXPIRED');return s;}
async function createEnvelope(ctx,body) {
 requireReady();if(!isOperator(ctx))core.fail(403,'LEGAL_CREATE_FORBIDDEN');
 const type=String(body.doc_type||'').toLowerCase();if(!['nda','msa'].includes(type))core.fail(400,'INVALID_DOCUMENT_TYPE');
 const sourceType=String(body.source_type||'');if(!['vendor','hub','onboarding'].includes(sourceType))core.fail(400,'INVALID_SOURCE_TYPE');
 const reference=core.cleanText(body.source_ref,160),title=core.cleanText(body.title,200);
 const v=Number(body.document_version||1);if(!Number.isSafeInteger(v)||v<1||v>9999)core.fail(400,'INVALID_VERSION');
 const people=body.signers;if(!Array.isArray(people)||people.length<1||people.length>8)core.fail(400,'INVALID_SIGNER_COUNT');
 const seen=new Set(); const signers=people.map((p,i)=>{const email=core.normalizeEmail(p.email);if(seen.has(email))core.fail(400,'DUPLICATE_SIGNER');seen.add(email);return {email,name:core.cleanText(p.name),organization:core.cleanText(p.organization),capacity:core.cleanText(p.capacity),kind:p.kind==='internal'?'internal':'external',sequence:i+1};});
 const original=core.pdfBuffer(body.pdf_base64),hash=core.sha256(original);
 // Check PDF readability before writing and block malformed PDF as final evidence.
 const {PDFDocument}=require('pdf-lib');await PDFDocument.load(original,{ignoreEncryption:false});
 await scanPdf(original);
 const id=crypto.randomUUID(),key=legalKey(id,'original.pdf');
 await storage.putObject({key,body:original,contentType:'application/pdf',metadata:{sha256:hash,version:String(v)}});
 try {return await tx(async c=>{
  await c.query(`INSERT INTO wos_legal_envelopes(id,source_type,source_ref,doc_type,document_version,title,original_object_key,original_sha256,original_bytes,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[id,sourceType,reference,type,v,title,key,hash,original.length,ctx.actorEmail]);
  for(const p of signers)await c.query(`INSERT INTO wos_legal_signers(envelope_id,signer_email,signer_name,organization,capacity,signer_kind,sequence_no) VALUES($1,$2,$3,$4,$5,$6,$7)`,[id,p.email,p.name,p.organization,p.capacity,p.kind,p.sequence]);
  await append(c,id,'envelope_created',ctx.actorEmail,{doc_type:type,source_type:sourceType,source_ref:reference,version:v,sha256:hash,signers:signers.map(s=>s.email)});
  return {id,status:'draft',original_sha256:hash,document_version:v,signers:signers.map(s=>({email:s.email,name:s.name,kind:s.kind}))};
 });}catch(e){await storage.deleteObject({key}).catch(()=>{});throw e;}
}
async function approveEnvelope(ctx,id) {
 requireReady();if(!isLegal(ctx))core.fail(403,'LEGAL_REVIEW_REQUIRED');requireMail();outbox.requireKey();
 // Signer invite codes are secrets; mail only trusted address, never include in HTTP response.
 return tx(async c=>{
 const e=await row(c,id);if(e.status!=='draft')core.fail(409,'NOT_DRAFT');if(e.created_by.toLowerCase()===ctx.actorEmail.toLowerCase())core.fail(403,'SEPARATION_OF_DUTIES');
 await getPdf(e.original_object_key,e.original_sha256);
 const people=(await c.query('SELECT * FROM wos_legal_signers WHERE envelope_id=$1 ORDER BY sequence_no',[id])).rows;
 const invites=people.map(s=>({s,token:s.signer_kind==='external'?core.randomToken():null}));
 for(const {s,token} of invites){await c.query(`UPDATE wos_legal_signers SET access_token_hash=$2,token_expires_at=now()+interval '7 days',status='invited' WHERE id=$1`,[s.id,token?core.digestToken(token):null]);}
 await c.query(`UPDATE wos_legal_envelopes SET status='in_progress',reviewed_by=$2,reviewed_at=now() WHERE id=$1`,[id,ctx.actorEmail]);
 await append(c,id,'legally_reviewed_and_invited',ctx.actorEmail,{signers:people.map(s=>s.signer_email),sha256:e.original_sha256});
 const internalBase=String(process.env.OPERATIONS_PORTAL_BASE_URL||process.env.PORTAL_BASE_URL||'').replace(/\/$/,'');
 const externalBase=String(process.env.VENDOR_PORTAL_BASE_URL||process.env.PORTAL_BASE_URL||'').replace(/\/$/,'');
 if((!/^https:\/\//.test(internalBase)||!/^https:\/\//.test(externalBase))&&process.env.NODE_ENV!=='development')core.fail(503,'SECURE_BASE_URL_REQUIRED');
 for(const {s,token} of invites){
  const url=s.signer_kind==='external'
   ?`${externalBase}/legal-sign.html#t=${encodeURIComponent(token)}`
   :`${internalBase}/legal-console.html#id=${encodeURIComponent(id)}`;
  await outbox.enqueue(c,{envelopeId:id,messageType:'invitation',to:s.signer_email,subject:`Signature requested: ${e.title}`,text:`You are invited to review and sign ${e.title}. Open ${url}. You will need a one-time verification code emailed to this address before signing. Do not forward this link.`,expiresAt:new Date(Date.now()+7*86400e3)});
 }
 return {id,status:'in_progress',queued_invitations:people.length};
 });
}
async function getPublic(token) {requireReady();const c=db();const s=await getAccess(c,token);const e={title:s.title,doc_type:s.doc_type,document_version:s.document_version,original_sha256:s.original_sha256,status:s.envelope_status};return publicStatus(e,s);}
async function getPublicPdf(token,executed=false){requireReady();const s=await getAccess(db(),token);if(executed){if(s.envelope_status!=='completed')core.fail(409,'NOT_EXECUTED');return getPdf(s.final_object_key,s.final_sha256);}if(!['in_progress','completed'].includes(s.envelope_status))core.fail(409,'NOT_ACTIVE');return getPdf(s.original_object_key,s.original_sha256);}
async function requestCode(token){requireReady();requireMail();outbox.requireKey();return tx(async c=>{
 const s=await getAccess(c,token);const envelope=await row(c,s.envelope_id);
 if(envelope.status!=='in_progress'||s.status!=='invited'||s.signer_kind!=='external')core.fail(409,'NOT_AVAILABLE');
 if(s.otp_issued_at&&Date.now()-new Date(s.otp_issued_at).getTime()<60e3)core.fail(429,'CODE_RATE_LIMIT');
 const otp=core.newOtp(),salt=crypto.randomBytes(16).toString('hex');
 await c.query(`UPDATE wos_legal_signers SET otp_hash=$2,otp_salt=$3,otp_expires_at=now()+interval '10 minutes',otp_issued_at=now(),otp_attempts=0,otp_verified_at=NULL,verified_session_hash=NULL,verified_session_expires_at=NULL WHERE id=$1`,[s.id,core.otpHash(otp,salt,process.env.WOS_LEGAL_OTP_PEPPER),salt]);
 await append(c,s.envelope_id,'one_time_code_requested',s.signer_email,{signer_id:s.id});
 await outbox.enqueue(c,{envelopeId:s.envelope_id,messageType:'otp',to:s.signer_email,subject:`WOS verification code for ${s.title}`,text:`Your WOS signature verification code is ${otp}. It expires in 10 minutes. If you did not request it, ignore this email.`,expiresAt:new Date(Date.now()+10*60e3)});
 return {queued:true,expires_in_seconds:600};
 });}
async function verifyCode(token,input){requireReady();return tx(async c=>{
 const s=await getAccess(c,token);const envelope=await row(c,s.envelope_id);const fresh=(await c.query('SELECT * FROM wos_legal_signers WHERE id=$1 FOR UPDATE',[s.id])).rows[0];
 if(envelope.status!=='in_progress'||fresh.status!=='invited'||fresh.signer_kind!=='external')core.fail(409,'NOT_AVAILABLE');
 if(fresh.otp_attempts>=5)core.fail(429,'TOO_MANY_ATTEMPTS');
 const valid=!!fresh.otp_expires_at&&Date.now()<new Date(fresh.otp_expires_at).getTime()&&core.checkOtp(input,fresh.otp_hash,fresh.otp_salt,process.env.WOS_LEGAL_OTP_PEPPER);
 // persist failed attempts; do not throw before committing.
 if(!valid){await c.query('UPDATE wos_legal_signers SET otp_attempts=otp_attempts+1 WHERE id=$1',[s.id]);await append(c,s.envelope_id,'verification_failed',s.signer_email,{signer_id:s.id});return {verified:false};}
 const session=core.randomToken();
 await c.query(`UPDATE wos_legal_signers SET otp_verified_at=now(),otp_hash=NULL,otp_salt=NULL,otp_expires_at=NULL,verified_session_hash=$2,verified_session_expires_at=now()+interval '15 minutes' WHERE id=$1`,[s.id,core.digestToken(session)]);
 await append(c,s.envelope_id,'signer_email_verified',s.signer_email,{signer_id:s.id});return {verified:true,signing_session:session,valid_for_seconds:900};
 });}
async function signEnvelope({token,ctx,id,body,req}){
 requireReady();const email=ctx?.actorEmail||null;
 return tx(async c=>{
  let signer;
  if(token){signer=await getAccess(c,token);}else{
    if(!email)core.fail(401,'SSO_REQUIRED');
    const r=await c.query(`SELECT * FROM wos_legal_signers WHERE envelope_id=$1 AND lower(signer_email)=lower($2) AND signer_kind='internal'`,[id,email]);signer=r.rows[0];if(!signer)core.fail(403,'NOT_ASSIGNED_SIGNER');
  }
  const e=await row(c,signer.envelope_id);
  const fresh=(await c.query('SELECT * FROM wos_legal_signers WHERE id=$1 FOR UPDATE',[signer.id])).rows[0];
  if(e.status!=='in_progress'||!['pending','invited'].includes(fresh.status))core.fail(409,'NOT_AVAILABLE');
  if(token){if(fresh.signer_kind!=='external')core.fail(403,'SSO_REQUIRED_FOR_INTERNAL_SIGNER');const secret=String(body.signing_session||'');if(!/^[A-Za-z0-9_-]{40,100}$/.test(secret)||!fresh.verified_session_hash||core.digestToken(secret)!==fresh.verified_session_hash||!fresh.verified_session_expires_at||Date.now()>=new Date(fresh.verified_session_expires_at).getTime())core.fail(403,'RECENT_EMAIL_VERIFICATION_REQUIRED');}
  if(body.consent!==true||body.intent!==true||body.consent_version!==core.CONSENT_VERSION)core.fail(400,'EXPLICIT_CONSENT_AND_INTENT_REQUIRED');
  const typed=core.cleanText(body.typed_name,180);
  if(typed.normalize('NFKC').toLocaleLowerCase()!==fresh.signer_name.normalize('NFKC').toLocaleLowerCase())core.fail(400,'NAME_MUST_MATCH_INVITATION');
  if(body.document_sha256!==e.original_sha256)core.fail(409,'DOCUMENT_VERSION_CHANGED');
  const original=await getPdf(e.original_object_key,e.original_sha256);
  const at=new Date().toISOString();
  await c.query(`UPDATE wos_legal_signers SET status='signed',consent_version=$2,consent_at=$3,intent_at=$3,typed_name=$4,signer_ip=$5,signer_user_agent=$6,signed_document_sha256=$7,signed_at=$3 WHERE id=$1`,[fresh.id,core.CONSENT_VERSION,at,typed,trustedIp(req),String(req.headers?.['user-agent']||'').slice(0,350),e.original_sha256]);
  await append(c,e.id,'document_electronically_signed',fresh.signer_email,{signer_id:fresh.id,source_sha256:e.original_sha256,consent_version:core.CONSENT_VERSION,identity_method:token?'email_otp':'sso',at});
  const everyone=(await c.query('SELECT * FROM wos_legal_signers WHERE envelope_id=$1 ORDER BY sequence_no',[e.id])).rows;
  if(everyone.some(s=>s.status!=='signed')) return {signed:true,envelope_status:'in_progress',remaining:everyone.filter(s=>s.status!=='signed').length};
  // Completed package is generated in this transaction; no "completed" status without stored PDF.
  const events=(await c.query('SELECT seq,event_type,actor_email,occurred_at,details,previous_hash,event_hash FROM wos_legal_events WHERE envelope_id=$1 ORDER BY seq',[e.id])).rows;
  const last=events[events.length-1].event_hash; const completed=new Date().toISOString();
  const manifest={schema:'wos-legal-v1',envelope_id:e.id,source_type:e.source_type,source_ref:e.source_ref,doc_type:e.doc_type,document_version:e.document_version,original_pdf_sha256:e.original_sha256,completed_at:completed,consent_version:core.CONSENT_VERSION,consent_disclosure_sha256:core.sha256(core.CONSENT+'\n'+core.DISCLOSURE+'\n'+core.INTENT),signers:everyone.map(s=>({email:s.signer_email,name:s.typed_name,organization:s.organization,capacity:s.capacity,method:s.signer_kind==='internal'?'sso':'email_otp',signed_at:new Date(s.signed_at).toISOString(),document_sha256:s.signed_document_sha256,signer_ip:s.signer_ip,user_agent:s.signer_user_agent})),last_event_hash:last,event_count:events.length};
  const att=core.attest(manifest);
  const signedPdf=await buildExecutedPdf(original,e,everyone,{completed_at:completed,last_event_hash:last,manifest_sha256:att.manifest_sha256});
  const finalKey=legalKey(e.id,'executed.pdf'); const hash=core.sha256(signedPdf);
  await storage.putObject({key:finalKey,body:signedPdf,contentType:'application/pdf',metadata:{sha256:hash,originalsha256:e.original_sha256}});
  // Store JSON signature manifest separately, with cryptographic signature (server-held Ed25519 key).
  await storage.putObject({key:legalKey(e.id,'signed-manifest.json'),body:Buffer.from(JSON.stringify({manifest,...att},null,2)),contentType:'application/json'});
  await c.query(`UPDATE wos_legal_envelopes SET status='completed',final_object_key=$2,final_sha256=$3,completion_manifest=$4,manifest_signature=$5,manifest_public_key=$6,completed_at=$7 WHERE id=$1`,[e.id,finalKey,hash,manifest,att.signature,att.public_key,completed]);
  // This event is deliberately after creation of manifest; the manifest seals the preceding event-chain hash.
  return {signed:true,envelope_status:'completed',executed_pdf_sha256:hash,manifest_sha256:att.manifest_sha256};
 });
}
async function getInternal(ctx,id,download=false){requireReady();if(!isLegal(ctx))core.fail(403,'LEGAL_ACCESS_DENIED');const e=(await db().query('SELECT * FROM wos_legal_envelopes WHERE id=$1',[id])).rows[0];if(!e)core.fail(404,'ENVELOPE_NOT_FOUND');if(download){if(e.status!=='completed')core.fail(409,'NOT_COMPLETED');return getPdf(e.final_object_key,e.final_sha256);}const signers=(await db().query(`SELECT signer_email,signer_name,organization,capacity,signer_kind,status,signed_at FROM wos_legal_signers WHERE envelope_id=$1 ORDER BY sequence_no`,[id])).rows;return {id:e.id,title:e.title,status:e.status,source_type:e.source_type,source_ref:e.source_ref,doc_type:e.doc_type,document_version:e.document_version,original_sha256:e.original_sha256,final_sha256:e.final_sha256,signers,completed_at:e.completed_at};}
async function verifyCompletion(ctx,id){requireReady();if(!isLegal(ctx))core.fail(403,'LEGAL_ACCESS_DENIED');const e=(await db().query('SELECT * FROM wos_legal_envelopes WHERE id=$1',[id])).rows[0];if(!e)core.fail(404,'ENVELOPE_NOT_FOUND');if(e.status!=='completed')return {valid:false,status:e.status};const bytes=await getPdf(e.final_object_key,e.final_sha256);const trusted=core.trustedPublicKeys();const ver=trusted.includes(e.manifest_public_key)&&core.verifyAttestation(e.completion_manifest,e.manifest_signature,e.manifest_public_key);const events=(await db().query('SELECT seq,event_type,actor_email,occurred_at,details,previous_hash,event_hash FROM wos_legal_events WHERE envelope_id=$1 ORDER BY seq',[id])).rows;let prev=null,valid=true;for(const item of events){const ev={seq:item.seq,event_type:item.event_type,actor_email:item.actor_email,occurred_at:new Date(item.occurred_at).toISOString(),details:item.details};if(item.previous_hash!==prev||core.eventDigest(prev,ev)!==item.event_hash)valid=false;prev=item.event_hash;}
 return {valid:!!ver&&valid&&core.sha256(bytes)===e.final_sha256&&prev===e.completion_manifest.last_event_hash,pdf_sha256:e.final_sha256,manifest_signature_valid:ver,audit_chain_valid:valid,original_sha256:e.original_sha256,completed_at:e.completed_at};}
async function assertSignedVendorEvidence(vendorRef,required){
 const types=['nda','msa'].filter(t=>required[t]);if(!types.length)return;
 requireReady();
 for(const type of types){
  const r=await db().query(`SELECT * FROM wos_legal_envelopes WHERE source_type='vendor' AND source_ref=$1 AND doc_type=$2 AND status='completed' ORDER BY document_version DESC LIMIT 1`,[vendorRef,type]);
  const e=r.rows[0];if(!e)core.fail(409,`SIGNED_${type.toUpperCase()}_REQUIRED`);
  if(!core.trustedPublicKeys().includes(e.manifest_public_key)||!core.verifyAttestation(e.completion_manifest,e.manifest_signature,e.manifest_public_key))core.fail(409,'LEGAL_SIGNATURE_INTEGRITY_FAILURE');
  if(e.completion_manifest.source_ref!==vendorRef||e.completion_manifest.doc_type!==type||e.completion_manifest.original_pdf_sha256!==e.original_sha256)core.fail(409,'LEGAL_EVIDENCE_LINKAGE_MISMATCH');
  await getPdf(e.final_object_key,e.final_sha256);
 }
}
async function decline(token){requireReady();return tx(async c=>{const s=await getAccess(c,token),e=await row(c,s.envelope_id);if(e.status!=='in_progress'||s.status==='signed')core.fail(409,'NOT_AVAILABLE');await c.query("UPDATE wos_legal_signers SET status='declined' WHERE id=$1",[s.id]);await c.query("UPDATE wos_legal_envelopes SET status='declined' WHERE id=$1",[s.envelope_id]);await append(c,e.id,'signer_declined',s.signer_email,{signer_id:s.id});return {status:'declined'};});}
async function getReviewPdf(ctx,id){requireReady();if(!isLegal(ctx))core.fail(403,'LEGAL_ACCESS_DENIED');const e=(await db().query('SELECT * FROM wos_legal_envelopes WHERE id=$1',[id])).rows[0];if(!e)core.fail(404,'ENVELOPE_NOT_FOUND');return getPdf(e.original_object_key,e.original_sha256);}
async function getSelf(ctx,id,download=false){requireReady();if(!ctx?.actorEmail)core.fail(401,'SSO_REQUIRED');const r=await db().query(`SELECT s.*,e.title,e.doc_type,e.document_version,e.original_sha256,e.original_object_key,e.status AS envelope_status FROM wos_legal_signers s JOIN wos_legal_envelopes e ON e.id=s.envelope_id WHERE e.id=$1 AND lower(s.signer_email)=lower($2) AND s.signer_kind='internal'`,[id,ctx.actorEmail]);const s=r.rows[0];if(!s)core.fail(403,'NOT_ASSIGNED_SIGNER');if(download)return getPdf(s.original_object_key,s.original_sha256);return {title:s.title,doc_type:s.doc_type,document_version:s.document_version,original_sha256:s.original_sha256,envelope_status:s.envelope_status,signer_name:s.signer_name,organization:s.organization,capacity:s.capacity,signer_status:s.status,consent_version:core.CONSENT_VERSION,consent_text:core.CONSENT,disclosure_text:core.DISCLOSURE,intent_text:core.INTENT};}
async function getSelfExecuted(ctx,id){requireReady();if(!ctx?.actorEmail)core.fail(401,'SSO_REQUIRED');const r=await db().query(`SELECT e.* FROM wos_legal_envelopes e JOIN wos_legal_signers s ON s.envelope_id=e.id WHERE e.id=$1 AND lower(s.signer_email)=lower($2) AND s.signer_kind='internal' AND s.status='signed'`,[id,ctx.actorEmail]);const e=r.rows[0];if(!e)core.fail(403,'NOT_ASSIGNED_SIGNER');if(e.status!=='completed')core.fail(409,'NOT_COMPLETED');return getPdf(e.final_object_key,e.final_sha256);}
async function getEvidence(ctx,id){requireReady();if(!isLegal(ctx))core.fail(403,'LEGAL_ACCESS_DENIED');const e=(await db().query('SELECT * FROM wos_legal_envelopes WHERE id=$1',[id])).rows[0];if(!e)core.fail(404,'ENVELOPE_NOT_FOUND');const events=(await db().query('SELECT seq,event_type,actor_email,occurred_at,details,previous_hash,event_hash FROM wos_legal_events WHERE envelope_id=$1 ORDER BY seq',[id])).rows;const signers=(await db().query('SELECT signer_email,signer_name,organization,capacity,signer_kind,status,consent_version,consent_at,intent_at,signed_document_sha256,signed_at,signer_ip,signer_user_agent FROM wos_legal_signers WHERE envelope_id=$1 ORDER BY sequence_no',[id])).rows;return {signers,envelope_id:id,status:e.status,source_ref:e.source_ref,document_sha256:e.original_sha256,final_sha256:e.final_sha256,manifest:e.completion_manifest,signature:e.manifest_signature,public_key:e.manifest_public_key,events};}
async function legalMailStatus(ctx){
 if(!isLegal(ctx))core.fail(403,'LEGAL_ACCESS_DENIED');
 const r=await db().query(`SELECT status,count(*)::int AS count FROM wos_legal_mail_outbox GROUP BY status`);
 return {counts:r.rows,worker_required:true,delivery:'at-least-once',status_checked_at:new Date().toISOString()};
}
module.exports={legalMailStatus,getReviewPdf,getSelf,getSelfExecuted,getEvidence,createEnvelope,approveEnvelope,getPublic,getPublicPdf,requestCode,verifyCode,signEnvelope,getInternal,verifyCompletion,assertSignedVendorEvidence,decline,isLegal,requireReady};
