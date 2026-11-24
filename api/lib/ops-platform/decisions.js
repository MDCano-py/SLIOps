'use strict';
const {digest,err,recurrenceCandidates}=require('./domain');
const ENGINE_VERSION='wos-deterministic-v1';
/**
 * Apache KIE/Kogito decision-service boundary. One configured URL (never user supplied),
 * short timeout, non-mutating invocation, and auditable provenance.
 * Set KIE_DMN_URL to the published Kogito endpoint for ChemicalLogistics/RiskBand.
 * Set KIE_REQUIRED=on to fail closed rather than evaluate local rules.
 */
async function kieRiskDecision(inputs,{fetchImpl=global.fetch}={}){
 const endpoint=String(process.env.KIE_DMN_URL||'').trim();
 if(!endpoint)return null;
 let target;try{target=new URL(endpoint);}catch{throw err('INVALID_KIE_URL','Configured decision service URL is invalid',503);}
 const local=['localhost','127.0.0.1','::1'].includes(target.hostname);
 if(target.protocol!=='https:'&&!(local&&target.protocol==='http:'))throw err('INSECURE_KIE_URL','KIE decision service must use HTTPS or loopback HTTP',503);
 if(typeof fetchImpl!=='function')throw err('KIE_UNAVAILABLE','Outbound decision service client unavailable',503);
 const headers={'Content-Type':'application/json','Accept':'application/json'};
 if(process.env.KIE_SERVICE_TOKEN)headers.Authorization=`Bearer ${process.env.KIE_SERVICE_TOKEN}`;
 let resp;
 try{resp=await fetchImpl(target.toString(),{method:'POST',headers,body:JSON.stringify(inputs),signal:AbortSignal.timeout(3000),redirect:'error'});}
 catch{throw err('KIE_UNAVAILABLE','Decision service unavailable or timed out',503);}
 if(!resp.ok)throw err('KIE_BAD_RESPONSE',`Decision service returned HTTP ${resp.status}`,503);
 const response=await resp.json().catch(()=>null);
 if(!response||typeof response!=='object'||!['critical','schedule','watch','ok','stale'].includes(String(response.RiskBand||response.risk||'').toLowerCase()))
   throw err('KIE_BAD_RESPONSE','Decision service response lacks supported RiskBand conclusion',503);
 return {band:String(response.RiskBand||response.risk).toLowerCase(),engine:'apache-kie-kogito-dmn',ruleset_version:String(process.env.KIE_DMN_VERSION||'chemical-risk-v1'),explanation:'Risk band evaluated by versioned KIE decision model'};
}
function localRisk(inputs){
 const age=inputs.measurementAgeDays,days=inputs.daysUntilEmpty;
 const risk=(age===null||age>2)?'stale':days===null?'stale':days<=2?'critical':days<=5?'schedule':days<=9?'watch':'ok';
 return {band:risk,engine:'wos-deterministic',ruleset_version:ENGINE_VERSION,explanation:age===null?'Missing measurement timestamp':age>2?'Reading older than 48 hours':days===null?'Depletion rate missing':`Estimated ${days} days until empty`};
}
function validRiskInputs(src){const d=src?.daysUntilEmpty,a=src?.measurementAgeDays;
 if(d!==null&&(!Number.isFinite(d)||d<0))throw err('INVALID_RISK_INPUT','daysUntilEmpty must be nonnegative number or null');
 if(a!==null&&(!Number.isFinite(a)||a<0))throw err('INVALID_RISK_INPUT','measurementAgeDays must be nonnegative number or null');
 return {daysUntilEmpty:d,measurementAgeDays:a};}
async function decideRisk(input,opts){const values=validRiskInputs(input);const enforce=String(process.env.KIE_REQUIRED||'').toLowerCase()==='on';let result;
 try{result=await kieRiskDecision(values,opts);}catch(e){if(enforce)throw e;result={...localRisk(values),fallback_from:'apache-kie',fallback_reason:e.code||'UNKNOWN'};}
 if(!result){if(enforce)throw err('KIE_NOT_CONFIGURED','KIE_REQUIRED but KIE_DMN_URL unset',503);result=localRisk(values);}
 return {...result,inputs_hash:digest(values),non_automatic:true};}
function decideRecurrence(target,historical){const matches=recurrenceCandidates(target,historical);
 return {engine:'wos-evidence-matching',ruleset_version:'recurrence-v1',inputs_hash:digest({target:target.id,historical_ids:historical.map(x=>x.id)}),repeated:matches.length>=2,matches,explanation:matches.length>=2?'Similar historical reports detected. Human review required.':'Insufficient evidence of recurring incidents.',non_automatic:true};}
module.exports={localRisk,validRiskInputs,kieRiskDecision,decideRisk,decideRecurrence};
