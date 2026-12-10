// Version: 1.0
const { createHmac, timingSafeEqual } = require('node:crypto');

function validSignature(url, params, token, signature) {
  if (!token || typeof signature !== 'string') return false;
  let data = url;
  for (const key of Object.keys(params).sort()) {
    const values = Array.isArray(params[key]) ? [...new Set(params[key])].sort() : [params[key]];
    for (const value of values) data += key + String(value);
  }
  const expected = Buffer.from(createHmac('sha1', token).update(data).digest('base64'));
  const actual = Buffer.from(signature);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

module.exports = function handler(req,res) {
  if (req.method !== 'POST') return res.status(405).end();
  const token = process.env.TWILIO_AUTH_TOKEN;
  const url = 'https://' + (process.env.VERCEL_PROJECT_PRODUCTION_URL || 'alert-system-iota.vercel.app') + '/api/call-status';
  let params = req.body;
  if (typeof params === 'string' || Buffer.isBuffer(params)) {
    const parsed = Object.create(null);
    for (const [key,value] of new URLSearchParams(String(params))) {
      if (Object.hasOwn(parsed,key)) parsed[key] = [].concat(parsed[key],value);
      else parsed[key] = value;
    }
    params = parsed;
  }
  if (!params || typeof params !== 'object' || !validSignature(url,params,token,req.headers['x-twilio-signature'])) return res.status(403).end();
  if (params.AccountSid !== process.env.TWILIO_ACCOUNT_SID) return res.status(403).end();
  const final = ['completed','busy','failed','no-answer','canceled'];
  if (!/^CA[a-fA-F0-9]{32}$/.test(params.CallSid || '') || !final.includes(params.CallStatus)) return res.status(400).end();
  const line = '[alert-check] call ' + params.CallSid + ' final status ' + params.CallStatus;
  if (params.CallStatus === 'completed') console.log(line); else console.error(line);
  return res.status(204).end();
};
module.exports.validSignature = validSignature;
