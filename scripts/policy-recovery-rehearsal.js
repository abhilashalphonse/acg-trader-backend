'use strict';
// Runs only against the disposable browser acceptance database; never production.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const mongoose = require('mongoose');
const uri = process.env.MONGODB_URI || '';
const hostedMt5 = process.env.PR72_MT5_HOSTED_ACCEPTANCE === '1'
 && process.env.GITHUB_ACTIONS === 'true'
 && uri === 'mongodb://127.0.0.1:27017/acg_pr72_browser_e2e?replicaSet=rs0';
const privateMt5 = (process.env.PR72_MT5_PRIVATE_ACCEPTANCE === '1' || hostedMt5)
 && process.env.MARKET_PROVIDER === 'mt5'
 && process.env.PLATFORM_EVENTS_ENABLED === 'false'
 && process.env.ACG_MONGO_RAILWAY_CUTOVER === 'false'
 && process.env.RECOVERY_SHA === '30254b958b26dccbf0ce8efb0838869b21fcb3ca'
 && (hostedMt5 || /^mongodb:\/\/acg-mt5-pilot-mongo:27017\/acg_mt5_acceptance_\d+\?replicaSet=acg-mt5$/.test(uri));
const localhost = /^mongodb:\/\/127\.0\.0\.1:27017\/acg_pr72_browser_e2e(?:\?|$)/.test(uri);
if (process.env.CI !== 'true' || process.env.PR72_E2E_DISPOSABLE !== '1'
 || !(process.env.MARKET_PROVIDER === 'mt5' ? privateMt5 : localhost)) throw Error('Disposable recovery guard required');
const { Tenant } = require('../src/modules/tenancy/tenant.model');
const { Position } = require('../src/modules/trading/position.model');
const { TradingAccount } = require('../src/modules/accounts/trading-account.model');
const { AccountControlService } = require('../src/modules/trading/account-control.service');
const policy = {FOREX:100,METAL:50,ENERGY:50,OTHER:50,INDEX:20,EQUITY:10,CRYPTO:2};
const sleep = ms => new Promise(r=>setTimeout(r,ms));
let child;
async function snapshot() {
 const db=mongoose.connection.db;
 return {
  accounts: await db.collection('tradingaccounts').find({}, {projection:{_id:1,'state.balance':1,'state.usedMargin':1}}).sort({_id:1}).toArray(),
  positions: await db.collection('positions').find({}, {projection:{_id:1,margin:1,status:1,openVolume:1}}).sort({_id:1}).toArray(),
  ledgers: await db.collection('accountledgers').find({}).sort({_id:1}).toArray()
 };
}
async function stop() {
 if (!child) return;
 const p = child;
 child = null;
 const exited = () => p.exitCode !== null || p.signalCode !== null;
 const configured = Number(process.env.SHUTDOWN_TIMEOUT_MS || 10000);
 assert.ok(Number.isSafeInteger(configured) && configured > 0, 'Invalid server shutdown deadline');
 if (!exited()) {
  p.kill('SIGTERM');
  const deadline = Date.now() + configured + 5000;
  while (!exited() && Date.now() < deadline) await sleep(100);
 }
 if (!exited()) {
  p.kill('SIGKILL');
  throw Error('Recovery shutdown timed out after server deadline and observation allowance');
 }
 assert.equal(p.signalCode, null, 'Recovery terminated by signal');
 assert.equal(p.exitCode, 0, 'Graceful shutdown failed');
}
async function allocatePort() {
 const probe = net.createServer();
 await new Promise((resolve,reject) => {
  probe.once('error',reject);
  probe.listen(0,'0.0.0.0',resolve);
 });
 const port = probe.address().port;
 await new Promise((resolve,reject) => probe.close(err=>err?reject(err):resolve()));
 return port;
}
async function boot(cwd, expected) {
 const port = await allocatePort();
 const logPath = path.join(process.env.RUNNER_TEMP,'recovery-startup.log');
 const offset = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
 const log=fs.openSync(logPath,'a',0o600);
 child=spawn(process.execPath,['src/server.js'],{cwd,env:{...process.env,PORT:String(port),LOG_LEVEL:'info',NODE_ENV:'test',PLATFORM_EVENTS_ENABLED:'false',RECONCILIATION_ENABLED:'false',WEEKEND_WORKER_ENABLED:'false',MARKET_CANDLE_LEGACY_CLEANUP_ENABLED:'false'},stdio:['ignore',log,log]});
 fs.closeSync(log);
 console.log('RECOVERY_PROCESS_START',JSON.stringify({pid:child.pid,port,phase:cwd===path.resolve(__dirname,'..')?'candidate':'baseline'}));
 const endpoint = 'http://127.0.0.1:'+port;
 let ready=false;
 for(let i=0;i<90;i++) {
  if(child.exitCode!==null || child.signalCode!==null) throw Error('Recovery process exited before health check');
  // Require the newly spawned child's own listening record before accepting HTTP.
  const lines=fs.readFileSync(logPath).subarray(offset).toString('utf8').split('\n');
  const listening=lines.some(line=>{
   try {const event=JSON.parse(line);return event.msg==='ACG Trader backend listening' && Number(event.port)===port;} catch{return false;}
  });
  if(listening) {
   try {
    const options={signal:AbortSignal.timeout(2000),headers:{Connection:'close'}};
    if (privateMt5) {
     const report = await (await fetch(endpoint+'/health/ready',options)).json();
     if (report.checks?.databaseConnected && report.checks?.marketOperational && report.trading?.started) {ready=true;break;}
    } else if ((await fetch(endpoint+'/health/live',options)).ok) {ready=true;break;}
   } catch {}
  }
  await sleep(1000);
 }
 assert.ok(ready,'Recovery health timeout: child listening record and health required');
 console.log('RECOVERY_PROCESS_READY',JSON.stringify({pid:child.pid,port}));
 const specs=await mongoose.connection.db.collection('instruments').find({}).toArray();
 assert.ok(specs.length>=300,'Catalog missing');
 for(const spec of specs) assert.equal(spec.defaultLeverage,policy[spec.assetClass],'Recovery changed leverage policy');
 assert.deepEqual(await snapshot(),expected,'Recovery changed durable financial state');
 await stop();
 assert.deepEqual(await snapshot(),expected,'Shutdown changed durable financial state');
 console.log('RECOVERY_PROCESS_STOPPED',JSON.stringify({port,graceful:true}));
}
async function main() {
 await mongoose.connect(uri);
 const tenant=await Tenant.create({name:'Recovery rehearsal',slug:'recovery-rehearsal'});
 const result=await new AccountControlService().provision({tenantId:String(tenant._id),externalRef:'recovery-legacy',ownerExternalRef:'recovery-owner',accountType:'DEMO',currency:'USD',initialBalance:'10000000',leverage:100,riskPolicy:{},tradingPermissionsVersion:1,tradingPermissions:{newsTrading:true,weekendHolding:true}});
 // Explicit synthetic pre-policy reservation: 0.01 BTC at 100, reserved at 100x.
 await Position.create({tenantId:tenant._id,accountId:result.account.id,sourceOrderId:new mongoose.Types.ObjectId(),symbol:'BTCUSD',side:'BUY',initialVolume:'0.01',openVolume:'0.01',entryPrice:'100',contractSize:'1',volumeStep:'0.01',quoteCurrency:'USD',margin:'0.01'});
 await TradingAccount.updateOne({_id:result.account.id},{$set:{'state.usedMargin':'0.01','state.freeMargin':'9999999.99'}});
 const expected=await snapshot();
 await boot(path.resolve(__dirname,'..'),expected);
 await boot(path.resolve(process.env.RECOVERY_CHECKOUT),expected);
 console.log('POLICY_PRESERVING_RECOVERY_PASS',JSON.stringify({recoverySha:process.env.RECOVERY_SHA,legacyMarginUnchanged:true,balancesUnchanged:true,ledgerUnchanged:true,startCommand:'node src/server.js',healthPath:'/health/live',isolated:true}));
}
main().catch(e=>{console.error('RECOVERY_REHEARSAL_FAILED',e.message);process.exitCode=1;}).finally(async()=>{try{await stop();}finally{await mongoose.disconnect();}});
