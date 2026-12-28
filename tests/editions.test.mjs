import {test} from 'node:test';
import assert from 'node:assert/strict';
import {editions,angle} from '../src/editions.mjs';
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
test('existing Telegram morning post links to all editions',()=>{
  const msg=formatDigest([],now);
  for(const id of ['chai','take','ciso']) assert.ok(msg.includes('/#'+id));
});
