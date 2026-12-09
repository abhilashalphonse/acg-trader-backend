'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');

function validateInventory(input, expectedSymbols) {
  const expected = new Set(expectedSymbols);
  assert(expected.size > 0 && expected.size === expectedSymbols.length && expected.size <= 512, 'Invalid expected symbol list');
  const rows = input.replace(/^\uFEFF/, '').trim().split(/\r?\n/).map(line => line.split('\t'));
  const meta = rows.shift();
  const end = rows.pop();
  assert(meta?.[0] === 'META' && meta[1] === '1' && meta[2] && meta.length === 6, 'Missing metadata');
  const serverClock = Number(meta[3]), utcClock = Number(meta[4]), build = Number(meta[5]);
  assert(Number.isSafeInteger(serverClock) && Number.isSafeInteger(utcClock) && serverClock > 0 && utcClock > 0 && build > 0, 'Invalid clock metadata');
  assert(end?.[0] === 'COMPLETE' && Number(end[1]) === expected.size, 'Incomplete terminal export');
  const symbols = new Map();
  let current = null;
  const review = [];
  for (const [kind, symbol, dayText, lane, indexText, fromText, toText] of rows) {
    assert(expected.has(symbol), 'Unexpected broker symbol: ' + symbol);
    if (kind === 'SYMBOL') {
      assert(!symbols.has(symbol), 'Duplicate symbol: ' + symbol);
      current = {symbol, lanes: new Map()};
      symbols.set(symbol, current);
      continue;
    }
    assert(current?.symbol === symbol, 'Out-of-order symbol record');
    const day = Number(dayText), index = Number(indexText);
    assert(/^[0-6]$/.test(dayText) && ['trade','quote'].includes(lane) && /^\d+$/.test(indexText) && index <= 64, 'Invalid lane coordinate');
    const key = day + ':' + lane;
    const entry = current.lanes.get(key) || {day, lane, sessions: [], ended: false};
    assert(!entry.ended && index === entry.sessions.length, 'Missing or duplicate session index');
    if (kind === 'SESSION') {
      const from = Number(fromText), to = Number(toText);
      assert(/^\d+$/.test(fromText) && /^\d+$/.test(toText) && from < 86400 && to <= 172800, 'Invalid raw session bounds');
      entry.sessions.push({from, to});
      if (from === to || to < from || from % 60 !== 0 || to % 60 !== 0) review.push({symbol, day, lane, from, to, reason:'BOUNDARY_REVIEW'});
    } else {
      assert(kind === 'END' && /^\d+$/.test(fromText), 'Invalid session termination');
      entry.ended = true;
      entry.terminalError = Number(fromText);
      if (entry.terminalError !== 0) review.push({symbol, day, lane, reason:'TERMINAL_END_CODE', code:entry.terminalError});
    }
    current.lanes.set(key, entry);
  }
  assert.equal(symbols.size, expected.size, 'Missing mapped instruments');
  for (const record of symbols.values()) {
    assert.equal(record.lanes.size, 14, 'Missing day/lane: ' + record.symbol);
    for (const entry of record.lanes.values()) assert(entry.ended, 'Unterminated lane');
    for (const lane of ['trade','quote']) if (![...record.lanes.values()].some(e => e.lane === lane && e.sessions.length > 0)) review.push({symbol:record.symbol,lane,reason:'EMPTY_WEEK'});
  }
  return {version:1, server:meta[2], serverClock, utcClock, build,
    symbols:[...symbols.values()].map(s=>({symbol:s.symbol,lanes:[...s.lanes.values()]})),review};
}
if (require.main === module) {
  const [inventory, mappingFile] = process.argv.slice(2);
  assert(inventory && mappingFile, 'Usage: node scripts/mt5/validate-session-inventory.js inventory.tsv symbols.txt');
  const expected = fs.readFileSync(mappingFile,'utf8').trim().split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  console.log(JSON.stringify(validateInventory(fs.readFileSync(inventory,'utf8'),expected),null,2));
}
module.exports = {validateInventory};
