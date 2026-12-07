// Version: 1.0
const test = require('node:test');
const assert = require('node:assert/strict');
const {createHmac} = require('node:crypto');
const {fresh,selectPrice,coinGeckoDue,deliverPending} = require('../lib/alert-helpers');
const {validSignature} = require('../api/call-status');
test('mark price wins; fallback is labeled; invalid prices ignored',()=>{
  assert.deepEqual(selectPrice(80,100,98,'futures-mark'),{price:98,source:'Binance futures mark'});
  assert.deepEqual(selectPrice(90,100,98,'spot'),{price:90,source:'CoinGecko fallback'});
  assert.equal(selectPrice(NaN,Infinity,0,'none').price,undefined);
});
test('timestamps and cadence',()=>{
  assert.equal(fresh(180000,200000,120000),true);
  assert.equal(fresh(1000,200000,120000),false);
  assert.equal(fresh(NaN,200000,120000),false);
  assert.equal(coinGeckoDue({},0,false),true);
  assert.equal(coinGeckoDue({coinGeckoSlot:0},120000,false),false);
  assert.equal(coinGeckoDue({coinGeckoSlot:0},240000,false),true);
});
test('resume second call without repeating first or email',async()=>{
  let durable={coins:{},pendingAlerts:[{id:'t',calls:2,sids:[],text:'mock',emailItems:[],current:[],createdAt:0}]};
  let calls=0,emails=0,ended=false;
  const deps={saveState:async h=>{durable=JSON.parse(JSON.stringify(h.data))},placeCall:async()=> 'SID'+(++calls),
    waitForCall:async()=>ended,sleep:async()=>{},sendEmail:async()=>{emails++;return 'sent'},log:()=>{},error:()=>{}};
  await deliverPending({data:structuredClone(durable)},deps);
  assert.deepEqual(durable.pendingAlerts[0].sids,['SID1']);
  ended=true;
  await deliverPending({data:structuredClone(durable)},deps);
  assert.equal(durable.pendingAlerts.length,0);
  assert.equal(calls,2);
  assert.equal(emails,1);
});
test('signature verification rejects forged signatures',()=>{
  const url='https://example.com/api/call-status', token='test-token', params={CallStatus:'completed',AccountSid:'AC123'};
  const signature=createHmac('sha1',token).update(url+'AccountSidAC123CallStatuscompleted').digest('base64');
  assert.equal(validSignature(url,params,token,signature),true);
  assert.equal(validSignature(url,{...params,CallStatus:'failed'},token,signature),false);
  assert.equal(validSignature(url,params,token,'bad'),false);
});
