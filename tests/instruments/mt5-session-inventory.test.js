'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {validateInventory}=require('../../scripts/mt5/validate-session-inventory');
function fixture() {
  const rows=['META\t1\tPU-Test\t1796850000\t1796842800\t6380','SYMBOL\tEURUSD.s'];
  for(let d=0;d<7;d++) for(const lane of ['trade','quote']) {
    const n=d===1?1:0;
    if(n)rows.push(['SESSION','EURUSD.s',d,lane,0,60,86400].join('\t'));
    rows.push(['END','EURUSD.s',d,lane,n,0].join('\t'));
  }
  rows.push('COMPLETE\t1');
  return rows.join('\n');
}
test('retains explicit midnight and separate quote/trade lanes',()=>{
  const r=validateInventory(fixture(),['EURUSD.s']);
  assert.equal(r.symbols[0].lanes.length,14);
  assert.equal(r.symbols[0].lanes.find(x=>x.day===1&&x.lane==='trade').sessions[0].to,86400);
  assert.equal(r.review.length,0);
});
test('rejects missing mapped symbols and truncated exports',()=>{
  assert.throws(()=>validateInventory(fixture(),['EURUSD.s','GBPUSD.s']));
  assert.throws(()=>validateInventory(fixture().replace('COMPLETE\t1',''),['EURUSD.s']));
  assert.throws(()=>validateInventory(fixture().replace('END\tEURUSD.s\t0\ttrade\t0\t0\n',''),['EURUSD.s']));
});
test('keeps second-level and overnight boundaries for review',()=>{
  const r=validateInventory(fixture().replace('60\t86400','86399\t60'),['EURUSD.s']);
  assert(r.review.some(x=>x.reason==='BOUNDARY_REVIEW'));
});
