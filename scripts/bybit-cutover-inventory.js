'use strict';
// Read-only inventory. Run inside the approved environment with its existing
// MongoDB connection configuration, never print the URI or customer records.
const mongoose = require('mongoose');
const { REFERENCE_MAPPINGS } = require('../src/modules/market-data/bybit-reference-mappings');
const uri = process.env.MONGODB_URI;
if (!uri || process.env.ACG_BYBIT_READONLY_INVENTORY !== '1') {
  console.error('Requires MONGODB_URI and ACG_BYBIT_READONLY_INVENTORY=1');
  process.exit(1);
}
async function main() {
  const connection = mongoose.createConnection(uri, {
    autoIndex:false, autoCreate:false, serverSelectionTimeoutMS:10000,
  });
  try {
    await connection.asPromise();
    if (connection.name !== 'acg_trader') throw new Error('Unexpected database');
    const db = connection.db;
    const grouped = (name, statuses) => db.collection(name).aggregate([
      {$match:{status:{$in:statuses}}},
      {$group:{_id:{symbol:'$symbol',status:'$status',side:'$side'},count:{$sum:1}}},
      {$sort:{'_id.symbol':1,'_id.status':1,'_id.side':1}},
    ],{maxTimeMS:10000}).toArray();
    const [positions, orders] = await Promise.all([
      grouped('positions',['OPEN']),
      grouped('orders',['RECEIVED','PENDING','TRIGGERED']),
    ]);
    const activeSymbols = [...new Set([...positions,...orders].map(x=>x._id.symbol))].sort();
    const result = {
      database:connection.name,
      positions:positions.map(x=>({...x._id,count:x.count})),
      orders:orders.map(x=>({...x._id,count:x.count})),
      mappedSymbolsWithExposure:activeSymbols.filter(s=>Object.hasOwn(REFERENCE_MAPPINGS,s)),
      unmappedSymbolsWithExposure:activeSymbols.filter(s=>!Object.hasOwn(REFERENCE_MAPPINGS,s)),
      disclaimer:'Inventory only; does not establish price parity, trigger safety, or approval to activate.',
    };
    console.log(JSON.stringify(result,null,2));
  } finally { await connection.close(); }
}
main().catch(e=>{console.error('INVENTORY_FAILED',e.name,e.code||'');process.exitCode=1;});
