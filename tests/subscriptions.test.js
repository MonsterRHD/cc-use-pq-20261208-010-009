import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir} from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import {build} from '../release/bundle.js';
import {startVenue} from '../schedule/http.js';
import {parseIcs,runSubscriptionVerification} from '../checks/subscriptionVerify.js';

let folder;
before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(),'festival-sub-test-'));
  await build(path.join(folder,'split'));
});
after(() => rm(folder,{recursive:true,force:true}));

function request(url,{method='GET',headers={},body}={}) {
  return new Promise((resolve,reject) => {
    const req = http.request(url,{method,headers},res => {
      const parts = [];
      res.on('data',part => parts.push(part));
      res.on('end',() => resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(parts).toString('utf8')}));
      res.on('error',reject);
    });
    req.on('error',reject);
    if (body !== undefined) req.end(body); else req.end();
  });
}

function postJson(server,route,value,method='POST') {
  return request(server.url + route,{method,headers:{'content-type':'application/json'},body:JSON.stringify(value)});
}

async function createSub(server,value) {
  const res = await postJson(server,'/api/subscriptions',value);
  assert.equal(res.status,201,res.body);
  return JSON.parse(res.body);
}

async function feed(server,desc,headers={}) {
  return request(server.url + desc.url,{headers});
}

test('subscription groups keep a stable address and stay independent when edited',async()=>{
  const server = await startVenue(path.join(folder,'split'));
  try {
    const A = await createSub(server,{name:'A组',ids:['opening','curator']});
    const B = await createSub(server,{name:'B组',ids:['opening','patterns']});
    assert.match(A.id,/^[a-f0-9]{32}$/);
    assert.notEqual(A.id,B.id);
    assert.equal(A.url,'/api/subscriptions/' + A.id + '/ics');
    const patched = await postJson(server,'/api/subscriptions/' + A.id,{ids:['curator']},'PATCH');
    assert.equal(patched.status,200,patched.body);
    const A2 = JSON.parse(patched.body);
    assert.equal(A2.id,A.id,'修改选项不换地址');
    assert.equal(A2.url,A.url);
    assert.equal(A2.rev,2);
    assert.deepEqual(A2.ids,['curator']);
    assert.equal(A2.removed[0]?.id,'opening','移出的场次进入撤回列表');
    const BNow = JSON.parse((await request(server.url + '/api/subscriptions/' + B.id)).body);
    assert.deepEqual(BNow.ids,['opening','patterns'],'另一组选择不受影响');
    assert.equal(BNow.rev,1);
    const list = JSON.parse((await request(server.url + '/api/subscriptions')).body);
    assert.equal(list.subscriptions.length,2);
  } finally { await server.stop(); }
});

test('feed follows session identity through reschedule and venue change',async()=>{
  const server = await startVenue(path.join(folder,'split'));
  try {
    const A = await createSub(server,{ids:['opening','curator']});
    const first = parseIcs((await feed(server,A)).body);
    const curatorUid = '2026-11-22.curator@festival.local';
    const before = first.events.find(e => e.uid === curatorUid);
    assert.equal(before.status,'CONFIRMED');
    assert.equal(before.start,'20261122T013000Z');
    assert.equal(before.location,'交流展厅');
    assert.equal(before.sequence,1);
    const change = await postJson(server,'/api/change',
      {version:1,id:'curator',stage:'court',start:580,end:622,reason:'移至演示庭院推迟'});
    assert.equal(change.status,200,change.body);
    const second = parseIcs((await feed(server,A)).body);
    const after = second.events.find(e => e.uid === curatorUid);
    assert.equal(after.uid,curatorUid,'改期换馆更新同一 UID');
    assert.equal(after.start,'20261122T014000Z');
    assert.equal(after.end,'20261122T022200Z');
    assert.equal(after.location,'演示庭院');
    assert.equal(after.sequence,2);
    assert.equal(after.status,'CONFIRMED');
    const opening = second.events.find(e => e.uid === '2026-11-22.opening@festival.local');
    assert.equal(opening.start,'20261122T003000Z');
    assert.equal(opening.location,'竞赛大厅');
    assert.equal(second.header['X-FESTIVAL-VERSION'],'2');
    assert.equal(second.header['X-FESTIVAL-PLAN-POSSIBLE'],'true');
  } finally { await server.stop(); }
});

test('cancelled session is published as CANCELLED on the same UID rather than omitted',async()=>{
  const server = await startVenue(path.join(folder,'split'));
  try {
    const B = await createSub(server,{ids:['opening','curator','patterns']});
    await postJson(server,'/api/change',
      {version:1,id:'curator',start:555,end:582,reason:'提前到冲突时段'});
    const cancel = await postJson(server,'/api/change',
      {version:2,id:'patterns',state:'cancelled',reason:'展品检修取消'});
    assert.equal(cancel.status,200,cancel.body);
    const feedText = (await feed(server,B)).body;
    const parsed = parseIcs(feedText);
    assert.equal(parsed.events.length,3,'取消条目仍在日历文件中');
    const patterns = parsed.events.find(e => e.uid === '2026-11-22.patterns@festival.local');
    assert.equal(patterns.status,'CANCELLED');
    assert.equal(patterns.state,'cancelled');
    assert.equal(patterns.sequence,3);
    assert.match(patterns.description,/展品检修取消/);
    assert.match(feedText,/^STATUS:CANCELLED$/m);
    assert.match(feedText,/CATEGORIES:已取消/);
    const descriptor = JSON.parse((await request(server.url + '/api/subscriptions/' + B.id)).body);
    assert.equal(descriptor.counts.cancelled,1);
    assert.equal(descriptor.counts.conflicts,1,'curator 改期造成 travel 冲突');
    assert.equal(descriptor.possible,false);
  } finally { await server.stop(); }
});

test('infeasible plan still feeds real changes while one-shot export keeps current rules',async()=>{
  const server = await startVenue(path.join(folder,'split'));
  try {
    const A = await createSub(server,{ids:['opening','curator']});
    await postJson(server,'/api/change',
      {version:1,id:'curator',start:555,end:582,reason:'制造步行冲突'});
    const subscription = await feed(server,A);
    assert.equal(subscription.status,200);
    const parsed = parseIcs(subscription.body);
    assert.equal(parsed.events.length,2);
    assert.equal(parsed.events.find(e=>e.uid.endsWith('curator@festival.local')).start,'20261122T011500Z');
    assert.equal(parsed.header['X-FESTIVAL-PLAN-POSSIBLE'],'false');
    const stale = await postJson(server,'/api/calendar',
      {version:1,ids:['opening','curator'],stepFree:false});
    assert.equal(stale.status,409);
    const blocked = await postJson(server,'/api/calendar',
      {version:2,ids:['opening','curator'],stepFree:false});
    assert.equal(blocked.status,422);
    const feasible = await postJson(server,'/api/calendar',
      {version:2,ids:['patterns'],stepFree:false});
    assert.equal(feasible.status,200);
    assert.match(feasible.body,/SEQUENCE:2/);
  } finally { await server.stop(); }
});

test('unchanged feed revalidation returns 304 with no body and ETag changes with content',async()=>{
  const server = await startVenue(path.join(folder,'split'));
  try {
    const A = await createSub(server,{ids:['opening']});
    const first = await feed(server,A);
    assert.equal(first.status,200);
    const etag = first.headers.etag;
    assert.match(etag,/^"[a-f0-9]{64}"$/);
    const revalidated = await feed(server,A,{'if-none-match':etag});
    assert.equal(revalidated.status,304);
    assert.equal(revalidated.body.length,0);
    assert.equal(revalidated.headers.etag,etag);
    await postJson(server,'/api/change',{version:1,id:'opening',start:520,end:560,reason:'开场微调'});
    const staleRevalidation = await feed(server,A,{'if-none-match':etag});
    assert.equal(staleRevalidation.status,200);
    assert.notEqual(staleRevalidation.headers.etag,etag);
    const newEtag = staleRevalidation.headers.etag;
    const again = await feed(server,A,{'if-none-match':newEtag});
    assert.equal(again.status,304);
    assert.equal(again.body.length,0);
  } finally { await server.stop(); }
});

test('user removal is a withdrawn tombstone; re-adding restores the live event and isolates groups',async()=>{
  const server = await startVenue(path.join(folder,'split'));
  try {
    const A = await createSub(server,{ids:['opening','curator']});
    const B = await createSub(server,{ids:['opening','curator']});
    const bEtag = (await feed(server,B)).headers.etag;
    const removed = await postJson(server,'/api/subscriptions/' + A.id,{ids:['curator']},'PATCH');
    assert.equal(removed.status,200);
    const aFeed = parseIcs((await feed(server,A)).body);
    const openingTomb = aFeed.events.find(e => e.uid === '2026-11-22.opening@festival.local');
    assert.equal(openingTomb.status,'CANCELLED');
    assert.equal(openingTomb.withdrawn,'user-removed');
    assert.match(openingTomb.description,/移出订阅/);
    const bConditional = await feed(server,B,{'if-none-match':bEtag});
    assert.equal(bConditional.status,304,'B 的内容不被 A 的选择调整影响');
    // 重新加入 opening：墓碑清除，事件恢复 CONFIRMED。
    const readded = await postJson(server,'/api/subscriptions/' + A.id,
      {ids:['curator','opening']},'PATCH');
    assert.equal(readded.status,200);
    const aAgain = parseIcs((await feed(server,A)).body);
    const openingLive = aAgain.events.find(e => e.uid === '2026-11-22.opening@festival.local');
    assert.equal(openingLive.status,'CONFIRMED');
    assert.equal(openingLive.withdrawn,null);
    assert.equal(aAgain.events.length,2);
  } finally { await server.stop(); }
});

test('subscription routes validate payloads and unknown ids with correct status',async()=>{
  const server = await startVenue(path.join(folder,'split'));
  try {
    assert.equal((await postJson(server,'/api/subscriptions',{ids:[]})).status,400);
    assert.equal((await postJson(server,'/api/subscriptions',{ids:['not-a-session']})).status,400);
    assert.equal((await postJson(server,'/api/subscriptions',{ids:['opening'],extra:1})).status,400);
    const unknown = 'a'.repeat(32);
    assert.equal((await request(server.url + '/api/subscriptions/' + unknown)).status,404);
    assert.equal((await request(server.url + '/api/subscriptions/' + unknown + '/ics')).status,404);
    assert.equal((await postJson(server,'/api/subscriptions/' + unknown,{ids:['opening']},'PATCH')).status,404);
    const A = await createSub(server,{ids:['opening']});
    const feedRes = await feed(server,A);
    assert.equal(feedRes.status,200);
    assert.match(feedRes.headers['content-type'],/text\/calendar/);
    assert.equal((await request(server.url + A.url,{method:'DELETE'})).status,404,'日历文件地址不接受删除');
    assert.equal((await request(server.url + '/api/subscriptions/' + A.id + '/ics',{method:'POST'})).status,405);
    const deleted = await request(server.url + '/api/subscriptions/' + A.id,{method:'DELETE'});
    assert.equal(deleted.status,200);
    assert.equal((await request(server.url + '/api/subscriptions/' + A.id)).status,404);
  } finally { await server.stop(); }
});

test('real Chromium creates, updates and checks two subscription groups with recorded evidence',{timeout:240000},async()=>{
  const output = await mkdtemp(path.join(os.tmpdir(),'festival-sub-e2e-'));
  try {
    const result = await runSubscriptionVerification({output});
    assert.equal(result.record.pass,true,result.record.error?.stack ?? '存在失败断言');
    assert.ok(result.record.assertions.length >= 50);
    assert.equal(result.record.calendar.summary.notModified >= 4,true);
    assert.ok(result.record.calendar.summary.fullFetches >= 8);
    assert.equal(result.record.page.errors.length,0);
    const files = await readdir(path.join(result.directory,'ics'));
    assert.ok(files.length >= 10,'应保存各阶段真实 ICS，实际 ' + files.length);
    const shots = await readdir(path.join(result.directory,'screenshots'));
    assert.ok(shots.length >= 4,'应保存关键页面截图，实际 ' + shots.length);
    assert.ok((await readdir(result.directory)).includes('记录.md'));
    assert.ok((await readdir(result.directory)).includes('record.json'));
  } finally {
    await rm(output,{recursive:true,force:true});
  }
});
