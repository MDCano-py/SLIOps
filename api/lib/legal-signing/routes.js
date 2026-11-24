'use strict';
const svc=require('./service');
const {fail}=require('./core');
function respond(res,status,body){res.setHeader('Cache-Control','no-store');return res.status(status).json(body);}
function bodyOf(req){if(!req.body)return {};if(typeof req.body==='object')return req.body;try{return JSON.parse(req.body);}catch{return null;}}
function pdf(res,data,name){res.setHeader('Cache-Control','private, no-store');res.setHeader('Content-Type','application/pdf');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Content-Disposition',`inline; filename="${name}"`);return res.status(200).send(data);}
function assertSameOrigin(req){
 const env=String(process.env.NODE_ENV||'').toLowerCase();
 if(env!=='production'&&env!=='staging')return;
 let expected;try{expected=new URL(process.env.PORTAL_BASE_URL).origin;}catch{fail(503,'ORIGIN_NOT_CONFIGURED');}
 const supplied=String(req.headers?.origin||'');
 if(supplied!==expected)fail(403,'CROSS_ORIGIN_REQUEST_BLOCKED');
}
function tokenFromPath(path){const m=/^\/hub\/action\/legal\/(status|document|executed|request-code|verify-code|sign|decline)$/.exec(path);return m?{action:m[1]}:null;}
async function handleLegalSigningRoutes(path,req,res,ctx){
 if(!path.startsWith('/hub/legal/')&&!path.startsWith('/hub/action/legal/'))return false;
 res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Content-Type-Options','nosniff');
 const method=req.method;
 try{
  const pub=tokenFromPath(path);
  if(pub){
   const {action}=pub; const token=String(req.headers?.['x-wos-legal-token']||''); if(!/^[A-Za-z0-9_-]{40,100}$/.test(token))return respond(res,401,{code:'INVITATION_TOKEN_REQUIRED'});
   if(action==='status'&&method==='GET')return respond(res,200,await svc.getPublic(token));
   if(action==='document'&&method==='GET')return pdf(res,await svc.getPublicPdf(token),'agreement-for-review.pdf');
   if(action==='executed'&&method==='GET')return pdf(res,await svc.getPublicPdf(token,true),'executed-agreement.pdf');
   if(action==='request-code'&&method==='POST')return respond(res,200,await svc.requestCode(token));
   if(action==='verify-code'&&method==='POST')return respond(res,200,await svc.verifyCode(token,bodyOf(req)?.code));
   if(action==='sign'&&method==='POST')return respond(res,200,await svc.signEnvelope({token,body:bodyOf(req)||{},req}));
   if(action==='decline'&&method==='POST')return respond(res,200,await svc.decline(token));
   return respond(res,405,{code:'METHOD_NOT_ALLOWED'});
  }
  if(path.startsWith('/hub/action/legal/')) return respond(res,404,{code:'NOT_FOUND'});
  if(!ctx?.actorEmail)fail(401,'SSO_REQUIRED');
  if(method==='POST')assertSameOrigin(req);
  if(path==='/hub/legal/mail-status'&&method==='GET')return respond(res,200,await svc.legalMailStatus(ctx));
  if(path==='/hub/legal/envelopes'&&method==='POST')return respond(res,201,await svc.createEnvelope(ctx,bodyOf(req)||{}));
  const m=/^\/hub\/legal\/envelopes\/([0-9a-f-]{36})(?:\/(approve|sign-self|self|self-source|self-executed|source|executed|verify|evidence))?$/.exec(path);
  if(m){const id=m[1],action=m[2]||'details';
   if(action==='self'&&method==='GET')return respond(res,200,await svc.getSelf(ctx,id));
   if(action==='self-source'&&method==='GET')return pdf(res,await svc.getSelf(ctx,id,true),'agreement-for-review.pdf');
   if(action==='self-executed'&&method==='GET')return pdf(res,await svc.getSelfExecuted(ctx,id),'executed-agreement.pdf');
   if(action==='source'&&method==='GET')return pdf(res,await svc.getReviewPdf(ctx,id),'agreement-for-review.pdf');
   if(action==='evidence'&&method==='GET')return respond(res,200,await svc.getEvidence(ctx,id));
   if(action==='details'&&method==='GET')return respond(res,200,await svc.getInternal(ctx,id));
   if(action==='approve'&&method==='POST')return respond(res,200,await svc.approveEnvelope(ctx,id));
   if(action==='sign-self'&&method==='POST')return respond(res,200,await svc.signEnvelope({ctx,id,body:bodyOf(req)||{},req}));
   if(action==='executed'&&method==='GET')return pdf(res,await svc.getInternal(ctx,id,true),'executed-agreement.pdf');
   if(action==='verify'&&method==='GET')return respond(res,200,await svc.verifyCompletion(ctx,id));
  }
  return respond(res,404,{code:'NOT_FOUND'});
 }catch(err){const st=Number(err.status)||500; if(st>=500)console.error('[legal-signing]',err.code||err.message);return respond(res,st,{code:err.code||'LEGAL_SIGNING_ERROR',message:st>=500?'Signing service unavailable':err.message});}
}
module.exports={handleLegalSigningRoutes,tokenFromPath};
