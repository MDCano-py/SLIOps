'use strict';
const {spawn}=require('node:child_process');
const {normalizeEmail,fail}=require('./core');
async function deliver({to,subject,text}) {
 const email=normalizeEmail(to);const from=normalizeEmail(process.env.WOS_LEGAL_MAIL_FROM);
 if(/[\r\n]/.test(subject)||subject.length>230)fail(400,'INVALID_SUBJECT');
 if(process.env.WOS_LEGAL_MAIL_TRANSPORT==='sendmail'){
  const path=process.env.WOS_LEGAL_SENDMAIL_PATH||'/usr/sbin/sendmail';
  return new Promise((resolve,reject)=>{
   const child=spawn(path,['-t','-i'],{shell:false,timeout:10000,stdio:['pipe','ignore','pipe']});let output='';
   child.stderr.on('data',v=>output+=String(v).slice(0,160));
   child.on('error',()=>reject(Object.assign(new Error('Local mail transport unavailable'),{code:'MAIL_UNAVAILABLE',status:503})));
   child.on('close',code=>code===0?resolve({ok:true}):reject(Object.assign(new Error('Local mail delivery rejected'),{code:'MAIL_FAILED',status:503})));
   child.stdin.end(`From: ${from}\r\nTo: ${email}\r\nSubject: ${subject}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${text}\r\n`);
  });
 }
 const {sendEmail}=require('../email/send-email');
 if(process.env.EMAIL_NOTIFICATIONS_ENABLED!=='true'||!process.env.RESEND_API_KEY)fail(503,'MAIL_DELIVERY_NOT_CONFIGURED');
 const r=await sendEmail({to:email,subject,text});if(!r.ok)fail(503,'MAIL_DELIVERY_FAILED');return r;
}
function requireMailConfigured(){if(process.env.WOS_LEGAL_MAIL_TRANSPORT==='sendmail'){if(!process.env.WOS_LEGAL_MAIL_FROM)fail(503,'MAIL_FROM_MISSING');return;}if(process.env.EMAIL_NOTIFICATIONS_ENABLED!=='true'||!process.env.RESEND_API_KEY)fail(503,'MAIL_DELIVERY_NOT_CONFIGURED');}
module.exports={deliver,requireMailConfigured};
