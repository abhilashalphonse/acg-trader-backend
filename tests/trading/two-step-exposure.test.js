const test = require('node:test');
const assert = require('node:assert/strict');
const { AccountControlService } = require('../../src/modules/trading/account-control.service');
const { calculateRequiredMargin } = require('../../src/modules/trading/execution-planner');
const { validatePreTradeRiskPolicy } = require('../../src/modules/trading/firm-risk-policy');
const { serializeAccount } = require('../../src/modules/trading/trading.serializer');
const v3 = require('../../src/modules/trading/two-step-exposure');
const grant = { version: v3.version, receipt: 'a'.repeat(64), phase: 1, fundedAccountId: 'challenge', ownerExternalRef:'owner' };
const base = () => ({
  _id: 'trader', tenantId: 'tenant', accountType:'CHALLENGE', ownerExternalRef:'owner',
  currency:'USD', leverage:100, status:'ACTIVE', tradingEnabled:true, riskProcessingState:'RESOLVED',
  metadata:new Map(Object.entries({riskPolicyVersion:'ACG_FUNDED_V2',challengeType:'TWO_STEP', phase:'1', fundedAccountId:'challenge'})),
  state:{ balance:'5000',initialBalance:'5000',equity:'5000',usedMargin:'0',freeMargin:'5000' }, riskPolicy:{},
});
const enrolled = () => ({ ...base(), exposureV3: {...grant,activatedAt:new Date()} });
const gold={symbol:'XAUUSD',contractSize:'100',defaultLeverage:50,quoteCurrency:'USD'};
test('gold margin doubles only for enrolled 2-Step accounts, and stricter limits survive',()=>{
  const margin = account => Number(calculateRequiredMargin({account,instrument:gold,volume:'0.1',fillPrice:'4000'}));
  assert.equal(margin(base()),800);
  const a=enrolled();
  assert.equal(margin(a),1600);
  assert.equal(v3.leverageCap(a,{symbol:'EURUSD'}),Infinity);
  assert.equal(v3.marginCap(a,'30'),'30');
  assert.equal(serializeAccount(a).capabilities.optionalStopLoss,true);
  assert.equal(serializeAccount(a).riskPolicy.maxMarginUsagePercent,'50');
  for(const accountType of ['DEMO','FUNDED']) assert.equal(margin({...a,accountType}),800);
  a.metadata.set('challengeType','ONE_STEP');
  assert.equal(margin(a),800);
});
test('used margin exactly 50% passes, spread or commissions can tip it over, no SL needed',()=>{
  const account=enrolled();
  account.state.usedMargin='900';
  const check=extra=>validatePreTradeRiskPolicy({account,instrument:gold,side:'BUY',volume:'0.1',entryPrice:'4000',requiredMargin:'1600',...extra});
  check({});
  for(const extra of [{projectedExecutionEquity:'4999.99'},{openingCommission:'0.01'}, {requiredMargin:'1600.00000001'}])
    assert.throws(()=>check(extra),{code:'MAX_MARGIN_USAGE'});
  assert.equal(v3.atLossThreshold('5000',{valuationStatus:'LIVE',floatingPnl:'-150'}),true);
  assert.equal(v3.atLossThreshold('5000',{valuationStatus:'STALE',floatingPnl:'-151'}),false);
  assert.equal(v3.atLossThreshold('5000',{valuationStatus:'LIVE',floatingPnl:'-149.99'}),false);
});
test('activation waits for both books, binds identity, replays once and never changes finances', async()=>{
  const account=base();
  let positions=1, orders=1, saves=0;
  const before=JSON.stringify(account.state);
  account.save=async()=>{saves++};
  const svc=new AccountControlService({commandQueue:{run:(_,fn)=>fn()},runTransaction:fn=>fn({}),
    accountModel:{findById:()=>({session:()=>account})},
    positionModel:{countDocuments:()=>({session:()=>positions})},
    orderModel:{countDocuments:()=>({session:()=>orders})}});
  const activate=(args={})=>svc.activateTwoStep('trader',{...grant,...args},'tenant');
  for(const bad of [{phase:2},{fundedAccountId:'x'},{ownerExternalRef:'x'}]) await assert.rejects(activate(bad),{code:'EXPOSURE_CONFLICT'});
  assert.equal((await activate()).status,'WAITING');
  positions=0;
  assert.equal((await activate()).status,'WAITING');
  assert.equal(saves,0);
  orders=0;
  assert.equal((await activate()).status,'ACTIVE');
  assert.equal((await activate()).status,'ACTIVE');
  await assert.rejects(activate({receipt:'b'.repeat(64)}),{code:'EXPOSURE_CONFLICT'});
  assert.equal(saves,1);
  assert.equal(JSON.stringify(account.state),before);
});
for (const factory of [enrolled,master]) test(factory.name + ' market and pending checks reject excess, including spread at fill, but allow a partial or full exit',()=>{
  const {planMarketOpen,planMarketClose}=require('../../src/modules/trading/execution-planner');
  const {planPendingOrder}=require('../../src/modules/trading/pending-order-planner');
  const account=factory();
  Object.assign(account.state,{dailyStartEquity:'5000',realizedPnlToday:'0',floatingPnl:'0',usedMargin:'900',freeMargin:'4100'});
  const instrument={...gold,status:'ACTIVE',executionEnabled:true,tickSize:'0.01',minVolume:'0.01',maxVolume:'100',volumeStep:'0.01',commissionPerLot:'0',maxQuoteAgeMs:5000};
  const quote={symbol:'XAUUSD',bid:3999,ask:4000,sequence:42,receivedAtMs:10000,isStale:false};
  const input={account,instrument,quote,side:'BUY',volume:'0.10',nowMs:10100};
  assert.throws(()=>planMarketOpen(input),{code:'MAX_MARGIN_USAGE'});
  assert.equal(planMarketOpen({...input,volume:'0.09'}).requiredMargin,'1440');
  assert.throws(()=>planPendingOrder({...input,type:'LIMIT',limitPrice:'3998',volume:'0.11',timeInForce:'GTC'}),{code:'MAX_MARGIN_USAGE'});
  Object.assign(account.state,{usedMargin:'3200',freeMargin:'1800'});
  const position={accountId:'trader',symbol:'XAUUSD',side:'BUY',status:'OPEN',openVolume:'0.2',entryPrice:'4000',contractSize:'100',volumeStep:'0.01',quoteCurrency:'USD',margin:'3200'};
  assert.equal(planMarketClose({...input,position}).remainingVolume,'0.1');
  assert.equal(planMarketClose({...input,position,volume:null}).remainingVolume,'0');
});

function master() {
  const account = enrolled();
  account.accountType = 'FUNDED';
  account.metadata.set('phase', '2');
  account.metadata.set('accountType', 'FUNDED');
  return account;
}

test('Master requires two-step provenance and a grant, with no change to other products', () => {
  const a = master();
  const margin = account => Number(calculateRequiredMargin({account,instrument:gold,volume:'0.1',fillPrice:'4000'}));
  assert.equal(margin(a),1600);
  assert.equal(serializeAccount(a).capabilities.exposureVersion, v3.version);
  assert.equal(serializeAccount(a).riskPolicy.maxMarginUsagePercent,'50');
  assert.equal(v3.leverageCap(a,{symbol:'EURUSD'}),Infinity);
  assert.equal(v3.marginCap(a,'30'),'30');
  assert.equal(margin({...a,exposureV3:undefined}),800);
  assert.equal(v3.active({...a,instantRisk:{}}),false);
  for(const [key,value] of [['phase','1'],['challengeType','ONE_STEP'],['accountType','CHALLENGE'],['fundedAccountId','']]) {
    const invalid=master();
    invalid.metadata.set(key,value);
    assert.equal(v3.active(invalid),false);
  }
  const input={...a,metadata:Object.fromEntries(a.metadata)};
  Object.assign(input.metadata,{exposureReceipt:grant.receipt,exposureVersion:v3.version});
  assert.equal(v3.provision(input).exposureV3.receipt,grant.receipt);
  input.metadata.challengeType='ONE_STEP';
  assert.throws(()=>v3.provision(input),{code:'EXPOSURE_CONFLICT'});
});

test('Master activation rejects a phase 2 command and waits for orders, positions and reserved margin',async()=>{
  const a=master();
  delete a.exposureV3;
  let positions=1, orders=0, saves=0;
  a.save=async()=>{saves++};
  const svc=new AccountControlService({commandQueue:{run:(_,fn)=>fn()},runTransaction:fn=>fn({}),
    accountModel:{findById:()=>({session:()=>a})},
    positionModel:{countDocuments:()=>({session:()=>positions})},
    orderModel:{countDocuments:()=>({session:()=>orders})}});
  const activate=accountType=>svc.activateTwoStep('trader',{...grant,phase:2,accountType},'tenant');
  await assert.rejects(activate('CHALLENGE'),{code:'EXPOSURE_CONFLICT'});
  await assert.rejects(activate(undefined),{code:'EXPOSURE_CONFLICT'});
  assert.equal((await activate('FUNDED')).status,'WAITING');
  positions=0; orders=1;
  assert.equal((await activate('FUNDED')).status,'WAITING');
  orders=0; a.state.usedMargin='1';
  assert.equal((await activate('FUNDED')).status,'WAITING');
  a.state.usedMargin='0';
  assert.equal((await activate('FUNDED')).status,'ACTIVE');
  assert.equal((await activate('FUNDED')).status,'ACTIVE');
  assert.equal(saves,1);
});
