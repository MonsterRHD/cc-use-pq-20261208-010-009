import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,appendFile,cp,rm} from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {brotliDecompressSync,gunzipSync} from 'node:zlib';
import {build,readBuild,checkBuild,closure,buildImpact,sha} from '../release/bundle.js';
import {startVenue} from '../schedule/http.js';
import {normalize,normalizeSet} from '../checks/scenarios.js';

let folder,lazy,whole;
before(async()=>{
  folder=await mkdtemp(path.join(os.tmpdir(),'festival-http-'));
  lazy=await build(path.join(folder,'split'));
  whole=await build(path.join(folder,'full'),'full');
});
after(()=>rm(folder,{recursive:true,force:true}));

function request(url,{method='GET',headers={},body}={}) {
  return new Promise((resolve,reject)=>{
    const req=http.request(url,{method,headers},res=>{
      const parts=[];
      res.on('data',part=>parts.push(part));
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(parts)}));
      res.on('error',reject);
    });
    req.on('error',reject);
    req.end(body);
  });
}

function post(server,route,value) {
  return request(server.url+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(value)});
}

async function liveFeed(server,after,header) {
  const response=await fetch(server.url+'/api/live?after='+after,{
    headers:header===undefined?{}:{'last-event-id':String(header)},
  });
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type'),/text\/event-stream/);
  const reader=response.body.getReader();
  let buffer='';
  const decoder=new TextDecoder();
  return {
    async find(event) {
      for(;;) {
        const end=buffer.indexOf('\n\n');
        if(end!==-1) {
          const part=buffer.slice(0,end);
          buffer=buffer.slice(end+2);
          if(part.includes('event: '+event+'\n')) {
            const id=Number(part.split('\n').find(line=>line.startsWith('id: ')).slice(4));
            const value=JSON.parse(part.split('\n').find(line=>line.startsWith('data: ')).slice(6));
            return {id,value};
          }
        } else {
          const {value,done}=await reader.read();
          if(done) throw new Error('stream closed');
          buffer+=decoder.decode(value,{stream:true});
        }
      }
    },
    close:()=>reader.cancel(),
  };
}

test('Rollup emitted assets retain distinct roles and immutable identity',async()=>{
  const split=buildImpact(lazy);
  const full=buildImpact(whole);
  assert.ok(split.initialGzip<full.initialGzip);
  assert.ok(split.planGzip>0);
  assert.ok(split.dispatchGzip>0);
  assert.equal(full.planGzip,0);
  assert.equal(full.dispatchGzip,0);
  assert.notEqual(lazy.features.plan,lazy.features.dispatch);
  assert.equal(whole.entry,whole.features.dispatch);
  assert.ok(!closure(lazy,lazy.entry).has(lazy.features.plan));
  assert.ok(!closure(lazy,lazy.entry).has(lazy.features.dispatch));
  assert.deepEqual(await readBuild(path.join(folder,'split')),lazy);
  assert.equal((await build(path.join(folder,'split'))).id,lazy.id);
  await assert.rejects(build(path.join(folder,'split'),'full'),/另一个/);
  await assert.rejects(build(folder,'invalid'),/类型/);
});

test('content corruption and manifest changes cannot pass load checks',async()=>{
  const damaged=path.join(folder,'damaged');
  await cp(path.join(folder,'split'),damaged,{recursive:true});
  const file=path.join(damaged,lazy.entry);
  assert.equal(sha(await readFile(file)),lazy.assets[lazy.entry].sha);
  await appendFile(file,'\n//damaged');
  await assert.rejects(readBuild(damaged),/内容不匹配/);
  await assert.rejects(startVenue(damaged),/内容不匹配/);
  const altered=structuredClone(lazy);
  altered.assets[altered.entry].size++;
  assert.throws(()=>checkBuild(altered),/身份/);
  altered.assets[altered.entry].imports.push('unknown');
  assert.throws(()=>checkBuild(altered),/资源清单/);
  assert.throws(()=>checkBuild(null),/清单无效/);
  assert.throws(()=>closure(lazy,'missing.js'),/依赖/);
});

test('HTTP startup serves actual compressed bundles and increased event selections',async()=>{
  const server=await startVenue(path.join(folder,'split'),{extra:30});
  try {
    const page=await request(server.url);
    assert.equal(page.status,200);
    assert.equal(page.headers['x-festival-release'],lazy.id);
    assert.match(page.body.toString(),/data-desk="false"/);
    const desk=await request(server.url+'/desk');
    assert.match(desk.body.toString(),/data-desk="true"/);
    const address=server.url+'/'+lazy.entry;
    const br=await request(address,{headers:{'Accept-Encoding':'br,gzip;q=0.1'}});
    assert.equal(br.headers['content-encoding'],'br');
    assert.equal(br.body.length,lazy.assets[lazy.entry].brotli);
    assert.equal(sha(brotliDecompressSync(br.body)),lazy.assets[lazy.entry].sha);
    const gzip=await request(address,{headers:{'Accept-Encoding':'br;q=0,gzip'}});
    assert.equal(gzip.headers['content-encoding'],'gzip');
    assert.equal(gzip.body.length,lazy.assets[lazy.entry].gzip);
    assert.equal(sha(gunzipSync(gzip.body)),lazy.assets[lazy.entry].sha);
    const identity=await request(address,{headers:{'Accept-Encoding':'gzip;q=0,br;q=0'}});
    assert.equal(identity.headers['content-encoding'],undefined);
    assert.equal(sha(identity.body),lazy.assets[lazy.entry].sha);
    assert.equal(identity.headers.vary,'Accept-Encoding');
    const directory=await request(server.url+'/api/program');
    assert.equal(directory.headers['cache-control'],'no-store');
    assert.equal(JSON.parse(directory.body).rows.length,39);
    assert.equal((await request(server.url+'/favicon.ico')).status,204);
    assert.equal((await request(server.url+'/not-found')).status,404);
    assert.equal((await request(server.url+'/api/change',{method:'PUT'})).status,405);
  } finally { await server.stop(); }
});

test('event stream replays by Last-Event-ID and falls back to verified snapshot', {timeout:15000},async()=>{
  const server=await startVenue(path.join(folder,'split'),{historySize:1});
  let first,reopened,old;
  try {
    first=await liveFeed(server,0);
    const initial=await first.find('snapshot');
    assert.equal(initial.id,1);
    assert.equal(initial.value.rows.length,9);
    const result=await post(server,'/api/change',{version:1,id:'curator',start:556,end:585,reason:'改期'});
    assert.equal(result.status,200);
    const next=await first.find('change');
    assert.deepEqual(next.value,JSON.parse(result.body));
    assert.equal(next.id,2);
    await first.close();
    first=null;
    const deadline=performance.now()+1000;
    while(server.live.connections!==0&&performance.now()<deadline) await delay(10);
    assert.equal(server.live.connections,0,'old client disconnected before new publish');
    const change=await post(server,'/api/change',{version:2,id:'curator',state:'cancelled',reason:'取消'});
    assert.equal(change.status,200);
    reopened=await liveFeed(server,0,2);
    const event=await reopened.find('change');
    assert.equal(event.id,3);
    assert.equal(event.value.session.state,'cancelled');
    old=await liveFeed(server,1);
    const snapshot=await old.find('snapshot');
    assert.equal(snapshot.id,3);
    assert.equal(snapshot.value.rows.find(row=>row.id==='curator').state,'cancelled');
    assert.equal(server.live.replayed,1);
    assert.equal(server.live.snapshots,2);
    assert.equal(server.live.changes,1);
  } finally {
    if(first) await first.close();
    if(reopened) await reopened.close();
    if(old) await old.close();
    await server.stop();
  }
});

test('invalid change responses do not interfere with plan calendar export',async()=>{
  const server=await startVenue(path.join(folder,'split'));
  try {
    const entry={version:1,id:'curator',start:555,end:582,reason:'提前'};
    assert.equal((await post(server,'/api/change',{...entry,version:0})).status,409);
    assert.equal((await post(server,'/api/change',{...entry,stage:'loft'})).status,422);
    assert.equal((await post(server,'/api/change',{...entry,id:'not-real'})).status,404);
    assert.equal((await request(server.url+'/api/change',{method:'POST',body:'wrong'})).status,415);
    assert.equal((await request(server.url+'/api/change',{method:'POST',headers:{'content-type':'application/json'},body:'broken'})).status,400);
    assert.equal((await post(server,'/api/change',{...entry,reason:'a'.repeat(9000)})).status,413);
    const appointment={version:1,ids:['opening','curator'],stepFree:false};
    const file=await post(server,'/api/calendar',appointment);
    assert.equal(file.status,200);
    assert.match(file.headers['content-type'],/text\/calendar/);
    assert.match(file.headers['content-disposition'],/festival\.ics/);
    assert.match(file.body.toString(),/SEQUENCE:1/);
    await post(server,'/api/change',entry);
    assert.equal((await post(server,'/api/calendar',appointment)).status,409);
    assert.equal((await post(server,'/api/calendar',{...appointment,version:2})).status,422);
    assert.equal(server.board.snapshot().version,2);
  } finally { await server.stop(); }
});

test('validation of browser workload rejects duplicate names, unsupported sizes and timing',()=>{
  const input={name:'weak-device',kind:'change',latency:70,width:390,extra:42};
  const spec=normalize(input);
  assert.equal(spec.kind,'change');
  assert.equal(spec.samples,1);
  assert.equal(spec.width,390);
  assert.equal(spec.extra,42);
  assert.throws(()=>normalize({...input,width:10}),/width/);
  assert.throws(()=>normalize({...input,cpu:9}),/cpu/);
  assert.throws(()=>normalize({...input,kind:'mock'}),/模式/);
  assert.throws(()=>normalize({...input,latency:1001}),/latency/);
  assert.throws(()=>normalize({...input,extra:101}),/extra/);
  assert.throws(()=>normalizeSet([input,input]),/重复/);
  assert.throws(()=>normalizeSet([]),/范围/);
});
