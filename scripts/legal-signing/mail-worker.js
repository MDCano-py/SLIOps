#!/usr/bin/env node
'use strict';
const {Pool}=require('pg');const {resolvePgSsl}=require('../../api/lib/hub/db/pg-ssl');
const {dispatch}=require('../../api/lib/legal-signing/outbox');
const {deliver,requireMailConfigured}=require('../../api/lib/legal-signing/mail');
const {loadDbEnv}=require('../db/env');
loadDbEnv();
async function once(){if(!process.env.DATABASE_URL)throw Error('DATABASE_URL required');requireMailConfigured();
 const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:resolvePgSsl(process.env.DATABASE_URL)});const c=await pool.connect();try{const r=await dispatch(c,{deliver});console.log(JSON.stringify({worker:'wos-legal-mail',...r}));}finally{c.release();await pool.end();}}
async function main(){if(process.argv.includes('--once'))return once();while(true){await once();await new Promise(resolve=>setTimeout(resolve,10000));}}
if(require.main===module)main().catch(e=>{console.error('Legal delivery worker failed:',e.code||e.message);process.exitCode=1});
module.exports={once};
