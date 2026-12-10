// Version: 1.0
function fresh(timestamp,now,maxAge) {
  return Number.isFinite(timestamp) && timestamp >= now-maxAge && timestamp <= now+60000;
}

function validPrice(p) { return typeof p === 'number' && Number.isFinite(p) && p > 0; }

function selectPrice(cgPrice,bnPrice,bnLow,bnSource) {
  if (bnSource === 'futures-mark' && validPrice(bnPrice)) return {price:Math.min(bnPrice,validPrice(bnLow)?bnLow:bnPrice),source:'Binance futures mark'};
  const candidates=[{price:cgPrice,source:'CoinGecko fallback'},{price:bnPrice,source:'Binance spot fallback'},{price:bnLow,source:'Binance spot fallback'}].filter(x=>validPrice(x.price));
  return candidates.reduce((best,x)=>!best||x.price<best.price?x:best,null)||{price:undefined,source:'unavailable'};
}

function coinGeckoDue(data,now,dry) { return dry || data.coinGeckoSlot !== Math.floor(now/240000); }

async function deliverPending(holder,deps) {
  const queue=holder.data.pendingAlerts||[];
  const job=queue[0];
  if (!job) return {called:0,pending:0};
  let called=0,error=null;
  try {
    if (!job.sids.length) {
      const sid=await deps.placeCall(job.text);
      if (!sid) throw Error('Missing call SID');
      job.sids.push(sid); called++;
      await deps.saveState(holder);
    }
    if (!job.email) {
      try { job.email=await deps.sendEmail(job.emailItems,job.current,job.createdAt); }
      catch(e) { job.email='failed: '+String(e.message||e); }
      deps.log('[alert-check] email '+job.email);
      await deps.saveState(holder);
    }
    while (job.sids.length<job.calls) {
      // Never deliberately overlap calls. Resume on a subsequent cron if the first is still active.
      if (!(await deps.waitForCall(job.sids[job.sids.length-1]))) break;
      await deps.sleep(3000);
      const sid=await deps.placeCall(job.text);
      if (!sid) throw Error('Missing call SID');
      job.sids.push(sid); called++;
      await deps.saveState(holder);
    }
    if (job.sids.length>=job.calls) {
      holder.data.pendingAlerts=queue.filter(j=>j.id!==job.id);
      await deps.saveState(holder);
    }
  } catch(e) {
    error=String(e.message||e);
    deps.error('[alert-check] pending delivery '+job.id+': '+error);
  }
  return {called:called,email:job.email,pending:holder.data.pendingAlerts.length,error:error};
}
module.exports = {fresh,validPrice,selectPrice,coinGeckoDue,deliverPending};
