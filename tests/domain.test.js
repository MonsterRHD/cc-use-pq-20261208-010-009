import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {day,clock,parseClock,makeProgram,filterSessions,verifyProgram} from '../schedule/program.js';
import {walkingMinutes,arrange,restorePlan} from '../schedule/itinerary.js';
import {createBoard} from '../schedule/board.js';
import {openBoard} from '../schedule/archive.js';
import {calendar,fold} from '../schedule/calendar.js';
import {createState} from '../site/state.js';

const base = makeProgram();
const moved = {version:1,id:'curator',start:555,end:582,reason:'为现场交流提前开场'};
const closed = {version:2,id:'opening',state:'cancelled',reason:'场设备中断'};

test('programme generates bounded unique events and stable chronological order',()=>{
  assert.equal(day,'2026-11-22');
  assert.equal(base.length,9);
  assert.equal(makeProgram(100).length,109);
  const rows = makeProgram(45);
  assert.equal(new Set(rows.map(row=>row.id)).size,54);
  assert.ok(rows.every((row,i)=>!i||row.start>=rows[i-1].start));
  assert.equal(rows[0].id,'practice-1');
  assert.deepEqual(filterSessions(base,{kind:'exhibit'}).map(row=>row.id),['curator','patterns','closing']);
  assert.deepEqual(filterSessions(base,{query:' 交流展厅 '}).map(row=>row.id),['curator','patterns','closing']);
  assert.deepEqual(filterSessions(base,{query:'ＴＨＥＯＲＹ'}).map(row=>row.id),['theory']);
  assert.throws(()=>filterSessions(base,{kind:'invalid'}),/分类/);
  assert.throws(()=>filterSessions(base,{visible:'invalid'}),/状态/);
  assert.throws(()=>makeProgram(101),/数量/);
  assert.throws(()=>makeProgram(1.1),/数量/);
  assert.throws(()=>verifyProgram([]),/数量/);
  assert.throws(()=>verifyProgram([...base,base[0]]),/身份/);
});

test('clock uses minute boundaries without changing day',()=>{
  assert.equal(clock(0),'00:00');
  assert.equal(clock(1439),'23:59');
  assert.equal(parseClock('09:15'),555);
  assert.equal(parseClock('23:59'),1439);
  assert.throws(()=>parseClock('9:15'),/格式/);
  assert.throws(()=>parseClock('24:00'),/范围/);
  assert.throws(()=>parseClock('10:60'),/范围/);
});

test('programme rejects same room conflict, excess capacity and invalid time',()=>{
  const first = base.find(row=>row.id==='opening');
  const second = base.find(row=>row.id==='theory');
  assert.doesNotThrow(()=>verifyProgram([first,{...second,start:first.end}]));
  assert.throws(()=>verifyProgram([first,{...second,start:first.end-1}]),/冲突/);
  assert.doesNotThrow(()=>verifyProgram([first,{...second,start:first.end-1,state:'cancelled'}]));
  assert.throws(()=>verifyProgram([{...first,size:500}]),/容量/);
  assert.throws(()=>verifyProgram([{...first,stage:'missing'}]),/身份/);
  assert.throws(()=>verifyProgram([{...first,start:-1}]),/日期/);
  assert.throws(()=>verifyProgram([{...first,end:1440}]),/日期/);
  assert.equal(base.find(row=>row.id==='theory').start,570);
});

test('itinerary distinguishes unknown, inaccessible, overlap, and insufficient transfer time',()=>{
  assert.equal(walkingMinutes('hall','gallery'),14);
  assert.equal(walkingMinutes('gallery','hall',true),18);
  assert.equal(walkingMinutes('hall','hall',true),0);
  assert.equal(walkingMinutes('loft','court',true),null);
  assert.throws(()=>walkingMinutes('bad','hall'),/场馆/);
  const valid = arrange(base,['curator','opening','opening'],true);
  assert.equal(valid.possible,true);
  assert.deepEqual(valid.ordered.map(row=>row.id),['opening','curator']);
  assert.deepEqual(valid.selected,['curator','opening']);
  const blocked = arrange(base,['workshop','unknown','theory','curator'],true);
  assert.deepEqual(blocked.failures.map(item=>item.code),['stairs','missing','overlap']);
  const board = createBoard(base);
  board.apply(moved);
  const travel = arrange(board.snapshot().rows,['opening','curator']);
  assert.equal(travel.possible,false);
  assert.deepEqual(travel.failures,[{id:'curator',previous:'opening',code:'travel',gap:5,required:14}]);
  board.apply(closed);
  const invalid = arrange(board.snapshot().rows,['opening','curator']);
  assert.deepEqual(invalid.failures,[{id:'opening',code:'cancelled'}]);
  assert.throws(()=>arrange(base,[5]),/选择/);
  assert.throws(()=>arrange(base,Array(25).fill('opening')),/选择/);
});

test('board protects committed state and replay only returns retained contiguous events',()=>{
  const board = createBoard(base,1);
  const seen = [];
  const unsubscribe = board.subscribe(event=>{event.session.start=0;seen.push(event.version);});
  const next = board.apply(moved);
  assert.deepEqual(seen,[2]);
  assert.equal(next.version,2);
  assert.equal(next.session.start,555);
  assert.equal(next.previous.start,570);
  assert.equal(board.snapshot().rows.find(row=>row.id==='curator').start,555);
  assert.deepEqual(board.updateFrom(1).events,[next]);
  assert.equal(board.updateFrom(2).events.length,0);
  next.session.start=2;
  assert.equal(board.updateFrom(1).events[0].session.start,555);
  unsubscribe();
  board.apply(closed);
  assert.deepEqual(seen,[2]);
  assert.equal(board.updateFrom(1).snapshot.version,3);
  assert.equal(board.updateFrom(2).events[0].version,3);
  assert.equal(board.updateFrom(4).snapshot.version,3);
  assert.equal(board.updateFrom(null).snapshot.version,3);
  assert.throws(()=>createBoard(base,0),/历史/);
});

test('invalid or stale changes leave version and subscriber state intact',()=>{
  const board = createBoard(base);
  const seen = [];
  board.subscribe(event=>seen.push(event));
  assert.throws(()=>board.apply({...moved,version:0}),{status:409});
  assert.throws(()=>board.apply({...moved,id:'bad'}),{status:404});
  assert.throws(()=>board.apply({...moved,reason:' '}),{status:400});
  assert.throws(()=>board.apply({...moved,title:'edit'}),{status:400});
  assert.throws(()=>board.apply({version:1,id:'curator',reason:'same'}),{status:400});
  assert.throws(()=>board.apply({...moved,stage:'loft'}),{status:422});
  assert.throws(()=>board.apply({...moved,stage:'hall',start:529,end:550}),{status:422});
  assert.deepEqual(board.snapshot().rows,base);
  assert.equal(board.snapshot().version,1);
  assert.deepEqual(seen,[]);
});

test('browser state preserves current choice and detects late/duplicate updates',()=>{
  const board = createBoard(base);
  const state = createState(board.snapshot(),'{"ids":["opening","curator"],"stepFree":true}');
  const notices=[];
  state.subscribe(action=>notices.push(action));
  assert.equal(state.itinerary().possible,true);
  const change=board.apply(moved);
  assert.equal(state.receive({...change,version:5}),'gap');
  assert.equal(state.get().version,1);
  assert.equal(state.receive(change),'accepted');
  assert.equal(state.receive(change),'duplicate');
  assert.deepEqual(state.get().ids,['opening','curator']);
  assert.equal(state.itinerary().possible,false);
  assert.equal(state.itinerary().failures[0].required,18);
  assert.deepEqual(notices,['schedule']);
  assert.equal(state.choose('unknown'),false);
  assert.equal(state.choose('curator'),true);
  assert.equal(state.itinerary().possible,true);
  assert.deepEqual(restorePlan(state.save()),{ids:['opening'],stepFree:true});
  assert.equal(state.replace({day:'unknown',version:3,rows:[]}),false);
  assert.equal(state.replace({day,version:1,rows:[]}),false);
  assert.deepEqual(restorePlan('corrupt'),{ids:[],stepFree:false});
  assert.deepEqual(restorePlan('{"ids":[3]}'),{ids:[],stepFree:false});
});

test('persistent board serializes competing writes and restores explicit history',async()=>{
  const folder=await mkdtemp(path.join(os.tmpdir(),'festival-record-'));
  const filename=path.join(folder,'events.json');
  try {
    const board=await openBoard(base,{historySize:1,filename});
    const seen=[];
    board.subscribe(event=>seen.push(event.version));
    const later={version:1,id:'theory',state:'cancelled',reason:'竞争提交'};
    const started=await Promise.allSettled([board.apply(moved),board.apply(later)]);
    assert.equal(started[0].status,'fulfilled');
    assert.equal(started[1].status,'rejected');
    assert.equal(started[1].reason.status,409);
    await board.apply(closed);
    assert.deepEqual(seen,[2,3]);
    const reopened=await openBoard(base,{historySize:1,filename});
    assert.deepEqual(reopened.snapshot(),board.snapshot());
    assert.equal(reopened.updateFrom(2).events[0].session.state,'cancelled');
    assert.equal(reopened.updateFrom(1).snapshot.version,3);
    await assert.rejects(openBoard(makeProgram(1),{filename}),/校验/);
    const value=JSON.parse(await readFile(filename,'utf8'));
    value.log[0].reason='意外改动';
    await writeFile(filename,JSON.stringify(value));
    await assert.rejects(openBoard(base,{filename}),/校验/);
  } finally { await rm(folder,{recursive:true,force:true}); }
});

test('calendar serializes local time as instants in stable order and fails on invalid plan',()=>{
  const board=createBoard(base);
  const args={ids:['curator','opening'],stepFree:false,version:1};
  const text=calendar(board.snapshot(),args);
  assert.match(text,/BEGIN:VCALENDAR/);
  assert.match(text,/DTSTART:20261122T003000Z/);
  assert.match(text,/DTEND:20261122T011000Z/);
  assert.match(text,/UID:2026-11-22.opening@festival.local/);
  assert.ok(text.indexOf('opening@')<text.indexOf('curator@'));
  assert.equal((text.match(/BEGIN:VEVENT/g)||[]).length,2);
  assert.ok(text.endsWith('\r\n'));
  assert.throws(()=>calendar(board.snapshot(),{...args,ids:[]}),{status:400});
  assert.throws(()=>calendar(board.snapshot(),{...args,ids:['workshop'],stepFree:true}),{status:422});
  board.apply(moved);
  assert.throws(()=>calendar(board.snapshot(),args),{status:409});
  assert.throws(()=>calendar(board.snapshot(),{...args,version:2}),{status:422});
  const folded=fold('注：'+'刺绣'.repeat(40));
  assert.ok(folded.split('\r\n').every(line=>Buffer.byteLength(line)<=75));
  assert.equal(folded.replaceAll('\r\n ',''),'注：'+'刺绣'.repeat(40));
});
