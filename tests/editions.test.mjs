import {test} from 'node:test';
import assert from 'node:assert/strict';
import {editions,angle} from '../functions/_shared/editions.js';
import {formatDigest} from '../functions/_shared/telegram-core.js';
const now = Date.UTC(2026,11,28,9);
const day=86400000;
const story=(id,age,score=1)=>({title:id,ts:now-age,priority:{score},cve_ids:[id]});
test('daily ranking, dedup and rolling seven days',()=>{
  const items=[story('old',8*day),story('future',-1),story('yesterday',day),story('a',5),story('a',6,90),story('b',1,80)];
  const result=editions({news:items},now);
  assert.deepEqual(result.chai.map(a=>a.title),['a','b']);
  assert.equal(result.week.length,3);
  assert.equal(result.lead.priority.score,90);
  assert.equal(editions({},now).lead,undefined);
});
test('cap morning picks without losing weekly totals',()=>{
  const rows=Array.from({length:9},(_,i)=>story(String(i),i));
  rows[2].exploit_in_wild=true;
  rows[2].priority.label='ACT NOW';
  const r=editions({advisories:rows},now);
  assert.equal(r.chai.length,5);
  assert.equal(r.week.length,9);
  assert.equal(r.urgent.length,1);
  assert.equal(r.exploited.length,1);
  assert.match(angle(rows[2])[0],/exposed/);
});
test('existing Telegram morning post has the new branding and website link',()=>{
  const msg=formatDigest([],now);
  assert.match(msg,/Chai Pe Charcha with Vikas/);
  assert.match(msg,/Vikas’s Security Take at 1 PM IST/);
  assert.match(msg,/CISO Corner at 6:30 PM IST/);
  assert.ok(!msg.includes('/#chai') && !msg.includes('/#take') && !msg.includes('/#ciso'));
});

import {formatSecurityTake,formatCisoCorner} from '../functions/_shared/telegram-editions.js';
import {publishToTelegram,telegramStatus} from '../functions/_shared/telegram-core.js';
const site='https://advisory.bcyberaware.co.in';
const env={TELEGRAM_BOT_TOKEN:'123:abc',TELEGRAM_CHANNEL:'@bcyberaware'};
class KV { constructor(){this.m=new Map()} async get(k){return this.m.has(k)?JSON.parse(this.m.get(k)):null} async put(k,v){this.m.set(k,v)} }
const start=Date.UTC(2026,11,29,0);
const date=(h,m)=>start+h*3600000+m*60000;
const payload={advisories:[{id:'example',title:'Example <VPN> vulnerability',category:'advisory',source:'Vendor & CERT',source_url:'https://example.com/advisory?a=1&b=2',ts:start,priority:{score:55,label:'THIS WEEK',reasons:['Vendor reports affected version']},action:{do_now:'Verify version; follow vendor mitigation.'}}],news:[],exploits:[]};
test('standalone edition messages contain evidence, source and website, with safe HTML',()=>{
  const take=formatSecurityTake(payload,date(7,30),site);
  assert.match(take,/Vikas’s Security Take/);
  assert.match(take,/Example &lt;VPN&gt;/);
  assert.match(take,/a=1&amp;b=2/);
  assert.match(take,/Automated practitioner guidance/);
  assert.match(take,/Verify version/);
  assert.ok(take.length < 4096);
  const ciso=formatCisoCorner(payload,date(13,0),site);
  assert.match(ciso,/CISO Corner/);
  assert.match(ciso,/Today in cyber/);
  assert.match(ciso,/Board question/);
  assert.ok(ciso.length < 4096);
  assert.equal(formatSecurityTake({},date(7,30),site),null);
  assert.equal(formatCisoCorner({},date(13,0),site),null);
});
test('three daily channel posts, retry after failure, no repeats or late catch-up',async()=>{
  const kv=new KV(), sent=[];
  let failTake=true;
  const fetchImpl=async (url,init)=>{
    const req=JSON.parse(init.body);
    if(url.endsWith('/getMe')) return Response.json({ok:true,result:{username:'test_bot'}});
    if(url.endsWith('/sendMessage')){
      if(failTake && /Vikas’s Security Take ·/.test(req.text)) return Response.json({ok:false,description:'temporary error'},{status:500});
      sent.push(req);
    }
    return Response.json({ok:true,result:[]});
  };
  const run=(h,m)=>publishToTelegram(env,payload,kv,date(h,m),{fetchImpl});
  await run(3,25);
  await run(3,30);
  await run(7,25);
  assert.equal(sent.length,1);
  assert.match(sent[0].text,/Chai Pe Charcha/);
  const failure=await run(7,30);
  assert.ok(failure.error);
  assert.equal((await telegramStatus(kv)).security_take_sent_for,null);
  failTake=false;
  await run(7,35);
  await run(7,40);
  assert.equal(sent.length,2);
  assert.match(sent[1].text,/Vikas’s Security Take ·/);
  await run(12,55);
  await run(13,0);
  await run(13,5);
  assert.equal(sent.length,3);
  assert.match(sent[2].text,/CISO Corner ·/);
  const status=await telegramStatus(kv);
  assert.equal(status.brief_sent_for,'2026-12-29');
  assert.equal(status.security_take_sent_for,'2026-12-29');
  assert.equal(status.roundup_sent_for,'2026-12-29');
  assert.equal(status.last_success_at,new Date(date(13,0)).toISOString());
  // Starting at 16:00 IST should not send the missed midday post.
  const late=new KV();
  await late.put('telegram:state:v1',JSON.stringify({ids:[],cves:[],webhook:1,digest_day:'2026-12-29'}));
  const r=await publishToTelegram(env,payload,late,date(10,30),{fetchImpl});
  assert.equal(r.take,undefined);
});
