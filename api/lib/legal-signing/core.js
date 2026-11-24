'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const CONSENT_VERSION = 'wos-esign-b2b-v1-2026-11';
const CONSENT = 'I consent to conduct this NDA/MSA transaction electronically, acknowledge that I can view and retain this PDF, and agree that my electronic signature has the same intended effect as my handwritten signature.';
const DISCLOSURE = 'Electronic-records disclosure: This consent applies to this specific NDA/MSA, not future agreements. You need a device with email and a PDF reader to access or retain the document. You may download the document now and request a paper copy from the sender without a fee. To use paper instead, decline this invitation and contact the sender. You may withdraw electronic-record consent before signing by declining. Withdrawing later does not undo an agreement already executed. Contact the sender to change your email address.';
const INTENT = 'I have reviewed this exact document and intend to sign it on behalf of the organization and in the capacity indicated.';
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const digestToken = t => sha256(Buffer.from(String(t), 'utf8'));
function fail(status, code, message) { const e = new Error(message || code); e.status = status; e.code = code; throw e; }
function normalizeEmail(value) { const s = String(value || '').trim().toLowerCase(); if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) || s.length > 250) fail(400,'INVALID_EMAIL'); return s; }
function cleanText(value, max=180) { const s=String(value||'').trim().replace(/[\x00-\x1F\x7F]/g,' '); if(!s||s.length>max) fail(400,'INVALID_TEXT'); return s; }
function pdfBuffer(input) { if(typeof input!=='string'||!input||input.length>14e6) fail(413,'PDF_TOO_LARGE'); const bytes=Buffer.from(input,'base64'); if(bytes.length<100||bytes.length>8*1024*1024||!bytes.subarray(0,8).toString('latin1').startsWith('%PDF-')) fail(400,'INVALID_PDF'); return bytes; }
function randomToken() {return crypto.randomBytes(32).toString('base64url');}
function newOtp() {return String(crypto.randomInt(0,100000000)).padStart(8,'0');}
function otpHash(otp,salt,pepper) {return crypto.scryptSync(`${otp}:${pepper}`,salt,32).toString('hex');}
function checkOtp(input,stored,salt,pepper) {if(!/^\d{8}$/.test(String(input||''))||!stored||!salt||!pepper)return false; const calc=Buffer.from(otpHash(input,salt,pepper),'hex'), original=Buffer.from(stored,'hex');return calc.length===original.length&&crypto.timingSafeEqual(calc,original);}
function stableStringify(obj) { if (Array.isArray(obj)) return `[${obj.map(stableStringify).join(',')}]`; if(obj && typeof obj==='object') return `{${Object.keys(obj).sort().map(k=>`${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`; return JSON.stringify(obj); }
function eventDigest(previous,event) { return sha256(`${previous||'GENESIS'}\n${stableStringify(event)}`); }
function keyPem() { const file=process.env.WOS_LEGAL_PRIVATE_KEY_FILE; if(!file) fail(503,'SIGNING_KEY_NOT_CONFIGURED'); return fs.readFileSync(file,'utf8'); }
function trustedPublicKeys() { const dir=process.env.WOS_LEGAL_TRUST_DIR;if(!dir)fail(503,'TRUST_DIRECTORY_NOT_CONFIGURED');return fs.readdirSync(dir).filter(n=>/\.pem$/.test(n)).map(n=>fs.readFileSync(require('node:path').join(dir,n),'utf8')); }
function currentTrustedKey(){const pub=crypto.createPublicKey(keyPem()).export({type:'spki',format:'pem'}).toString();if(!trustedPublicKeys().includes(pub))fail(503,'SIGNING_KEY_NOT_TRUSTED');return pub;}
function attest(manifest, key=keyPem()) { const data=Buffer.from(stableStringify(manifest)); return {signature:crypto.sign(null,data,crypto.createPrivateKey(key)).toString('base64'), public_key:crypto.createPublicKey(key).export({type:'spki',format:'pem'}).toString(), algorithm:'Ed25519', manifest_sha256:sha256(data)}; }
function verifyAttestation(manifest,signature,publicKey) { try{return crypto.verify(null,Buffer.from(stableStringify(manifest)),crypto.createPublicKey(publicKey),Buffer.from(signature,'base64'));}catch{return false;} }
function getIssuerName() {return String(process.env.WOS_LEGAL_ISSUER || 'Streamline Innovations WOS');}
module.exports={CONSENT_VERSION,CONSENT,DISCLOSURE,INTENT,sha256,digestToken,normalizeEmail,cleanText,pdfBuffer,randomToken,newOtp,otpHash,checkOtp,stableStringify,eventDigest,attest,verifyAttestation,trustedPublicKeys,currentTrustedKey,fail,getIssuerName};
