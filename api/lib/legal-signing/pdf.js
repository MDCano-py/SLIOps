'use strict';
const {CONSENT,INTENT,getIssuerName}=require('./core');
async function buildExecutedPdf(original, envelope, signers, certificate) {
  const {PDFDocument,StandardFonts,rgb}=require('pdf-lib');
  const doc=await PDFDocument.load(original,{updateMetadata:false});
  if (!doc.getPageCount()) throw new Error('Empty PDF');
  const font=await doc.embedFont(StandardFonts.Helvetica);
  const bold=await doc.embedFont(StandardFonts.HelveticaBold);
  let page=doc.addPage([612,792]); let y=752;
  const next=(h=17)=>{ if(y<h+62){page=doc.addPage([612,792]);y=752;} };
  const text=(str,{size=10,strong=false,indent=0,spacing=17}={})=>{
    for(const line of String(str).match(/.{1,92}(?:\s|$)|.{1,92}/g)||['']){
      next(spacing);page.drawText(line.trim().replace(/[^\x20-\x7e]/g,'?'),{x:42+indent,y,size,font:strong?bold:font,color:rgb(.1,.16,.24)});y-=spacing;
    }
  };
  text('WOS ELECTRONIC SIGNATURE EXECUTION CERTIFICATE',{size:15,strong:true,spacing:24});
  text('Issuer: '+getIssuerName());
  text('Document title: '+envelope.title);
  text('Document type: '+envelope.doc_type.toUpperCase()+' | Version: '+envelope.document_version);
  text('Envelope ID: '+envelope.id);
  text('Original PDF SHA-256: '+envelope.original_sha256,{size:9});
  text('Execution date: '+certificate.completed_at);
  text('');
  text('SIGNER ATTESTATIONS',{strong:true,spacing:22});
  for(const s of signers){
    text('Electronically signed by: '+s.typed_name,{strong:true});
    text('Email: '+s.signer_email+' | Organization: '+s.organization);
    text('Capacity: '+s.capacity+' | Date (UTC): '+new Date(s.signed_at).toISOString());
    text('Authenticated through: '+(s.signer_kind==='internal'?'Entra/AuthBridge SSO':'Email link and one-time code'));
    text('Consent version: '+s.consent_version);
    text('');
  }
  text('ELECTRONIC CONSENT AND SIGNING INTENT',{strong:true,spacing:21});
  text(CONSENT,{size:9,spacing:15});text(INTENT,{size:9,spacing:15});text('');
  text('AUDIT CERTIFICATE',{strong:true,spacing:21});
  text('Event-chain SHA-256: '+certificate.last_event_hash,{size:9});
  text('Signed manifest SHA-256: '+certificate.manifest_sha256,{size:9});
  text('Manifest signature: Ed25519 (detached, held with WOS completion record)',{size:9});
  text('The original pages precede this certificate. This copy is a WOS evidence package.',{size:9});
  return Buffer.from(await doc.save({useObjectStreams:false}));
}
module.exports={buildExecutedPdf};
