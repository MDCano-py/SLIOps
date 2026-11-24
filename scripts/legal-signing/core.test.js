'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const crypto=require('node:crypto');const fs=require('node:fs');const os=require('node:os');const path=require('node:path');
const core=require('../../api/lib/legal-signing/core');
test('signing manifest is deterministic, verifiable and invalidates changes',()=>{
 const {privateKey,publicKey}=crypto.generateKeyPairSync('ed25519');const pem=privateKey.export({type:'pkcs8',format:'pem'}).toString();
 const data={b:2,a:{z:'yes',k:['signed']}};const a=core.attest(data,pem);
 assert.equal(a.algorithm,'Ed25519');assert.equal(core.verifyAttestation(data,a.signature,a.public_key),true);
 assert.equal(core.verifyAttestation({b:3,a:data.a},a.signature,a.public_key),false);
 assert.equal(a.public_key,publicKey.export({type:'spki',format:'pem'}).toString());
});
test('trusted key pinning rejects unregistered keys',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wos-legal-'));const {privateKey,publicKey}=crypto.generateKeyPairSync('ed25519');
 const k=path.join(dir,'signer.key');const t=path.join(dir,'trusted');fs.mkdirSync(t);
 fs.writeFileSync(k,privateKey.export({format:'pem',type:'pkcs8'}));
 const previous={...process.env};
 try{process.env.WOS_LEGAL_PRIVATE_KEY_FILE=k;process.env.WOS_LEGAL_TRUST_DIR=t;
  assert.throws(()=>core.currentTrustedKey(),e=>e.code==='SIGNING_KEY_NOT_TRUSTED');
  const pub=publicKey.export({type:'spki',format:'pem'}).toString();fs.writeFileSync(path.join(t,'active.pem'),pub);
  assert.equal(core.currentTrustedKey(),pub);assert.deepEqual(core.trustedPublicKeys(),[pub]);
 }finally{process.env=previous;fs.rmSync(dir,{recursive:true,force:true});}
});
test('hashed invitation tokens do not reveal original secret',()=>{const token=core.randomToken();assert.equal(core.digestToken(token).length,64);assert.ok(token.length>=40);assert.notEqual(core.digestToken(token),token);assert.notEqual(core.digestToken(core.randomToken()),core.digestToken(token));});
test('8-digit OTP derives salted peppered hash with timing safe equality',()=>{const code=core.newOtp(),salt=crypto.randomBytes(16).toString('hex'),pepper='x'.repeat(48);assert.match(code,/^\d{8}$/);const digest=core.otpHash(code,salt,pepper);assert.equal(core.checkOtp(code,digest,salt,pepper),true);assert.equal(core.checkOtp('0000000',digest,salt,pepper),false);assert.equal(core.checkOtp(code,digest,salt,'z'.repeat(48)),false);assert.notEqual(digest,core.otpHash(code,'changed',pepper));});
test('audit events chain to exact canonical event content',()=>{const a={seq:1,event_type:'created',actor_email:'a@b.com',occurred_at:'2026-11-23T00:00:00.000Z',details:{b:2,a:1}};const h1=core.eventDigest(null,a);assert.equal(h1.length,64);assert.equal(h1,core.eventDigest(null,{...a,details:{a:1,b:2}}));assert.notEqual(h1,core.eventDigest(null,{...a,details:{a:99,b:2}}));assert.notEqual(core.eventDigest(h1,a),h1);});
test('invalid email and PDF inputs fail closed',()=>{assert.throws(()=>core.normalizeEmail('attacker\nBcc:foo'),e=>e.code==='INVALID_EMAIL');assert.throws(()=>core.pdfBuffer(Buffer.from('not a PDF').toString('base64')),e=>e.code==='INVALID_PDF');assert.throws(()=>core.pdfBuffer(''),e=>e.code==='PDF_TOO_LARGE');});
test('consent and intent are independently affirmative',()=>{assert.match(core.CONSENT,/electronic/);assert.match(core.INTENT,/intend to sign/);assert.ok(core.CONSENT_VERSION);});
test('SQL migrations preserve signed evidence and audit trail',()=>{const sql=fs.readFileSync(path.join(__dirname,'../../migrations/022_legal_signing.sql'),'utf8');for(const phrase of ['wos_legal_events_immutable','wos_legal_envelopes_immutable','wos_legal_signers_immutable','original_sha256','manifest_signature','UNIQUE (source_type,source_ref,doc_type,document_version)']) assert.ok(sql.includes(phrase));});
test('external links avoid logging tokens in HTTP URL paths',()=>{const service=fs.readFileSync(path.join(__dirname,'../../api/lib/legal-signing/service.js'),'utf8'),routes=fs.readFileSync(path.join(__dirname,'../../api/lib/legal-signing/routes.js'),'utf8');assert.ok(service.includes('legal-sign.html#t='));assert.ok(routes.includes("'x-wos-legal-token'"));assert.ok(!routes.includes('/legal/${token}'));});
test('PDF scanning fails closed when production AV is not configured',async()=>{
 const scan=require('../../api/lib/legal-signing/scanner').scanPdf;const previous={...process.env};
 try{process.env.NODE_ENV='production';process.env.WOS_LEGAL_AV_MODE='off';await assert.rejects(scan(Buffer.from('%PDF-1.7\n...')),e=>e.code==='LOCAL_AV_SCANNING_REQUIRED');}finally{process.env=previous;}
});
test('PDF scanner uses a local executable and handles clean, infected, and failed scans on all platforms',async()=>{
 const {EventEmitter}=require('node:events');
 const {createPdfScanner}=require('../../api/lib/legal-signing/scanner');
 const previous={...process.env};
 const mockSpawn=(exitCode,shouldError=false)=> (command,args,options)=>{
   assert.equal(command,'wos-clamscan-test-binary');
   assert.equal(args[0],'--no-summary');
   assert.match(args[1],/document\.pdf$/);
   assert.equal(options.shell,false);
   assert.equal(options.timeout,30000);
   const child=new EventEmitter();
   process.nextTick(()=> shouldError ? child.emit('error',new Error('ENOENT')) : child.emit('close',exitCode,null));
   return child;
 };
 try{
   process.env.NODE_ENV='staging';
   process.env.WOS_LEGAL_AV_MODE='clamav';
   process.env.WOS_LEGAL_CLAMSCAN_PATH='wos-clamscan-test-binary';
   assert.deepEqual(await createPdfScanner(mockSpawn(0))(Buffer.from('%PDF-1.7\n...')),{scanned:true});
   await assert.rejects(createPdfScanner(mockSpawn(1))(Buffer.from('%PDF-1.7\n...')),e=>e.code==='DOCUMENT_MALWARE_DETECTED');
   await assert.rejects(createPdfScanner(mockSpawn(2))(Buffer.from('%PDF-1.7\n...')),e=>e.code==='DOCUMENT_MALWARE_SCAN_FAILED');
   await assert.rejects(createPdfScanner(mockSpawn(null,true))(Buffer.from('%PDF-1.7\n...')),e=>e.code==='AV_UNAVAILABLE');
 }finally{process.env=previous;}
});
test('disclosure text communicates alternatives to electronic signing',()=>{assert.match(core.DISCLOSURE,/paper copy/);assert.match(core.DISCLOSURE,/withdraw/);assert.match(core.DISCLOSURE,/PDF reader/);});
test('production legal requests enforce same-origin conditions',()=>{const src=fs.readFileSync(path.join(__dirname,'../../api/lib/legal-signing/routes.js'),'utf8');assert.ok(src.includes('CROSS_ORIGIN_REQUEST_BLOCKED'));assert.ok(src.includes('if(method===\'POST\')assertSameOrigin(req)'));});
