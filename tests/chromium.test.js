import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {examine} from '../checks/examine.js';
import {startChromium,perform} from '../checks/browser.js';
import {validateReport,headline,judge,paired,percentile} from '../checks/report.js';
import {normalize} from '../checks/scenarios.js';
import {startVenue} from '../schedule/http.js';
import {build} from '../release/bundle.js';

let folder,report,output;
const scenarios=[
  {name:'browse-check',kind:'browse',width:390,height:844,kbps:5000,extra:24},
  {name:'planner-check',kind:'plan'},
  {name:'live-check',kind:'change',dataDelay:60,latency:40,cpu:2},
];
before(async()=>{
  folder=await mkdtemp(path.join(os.tmpdir(),'festival-browser-'));
  const run=await examine({scenarios,output:folder});
  report=run.report;
  output=run.directory;
});
after(()=>rm(folder,{recursive:true,force:true}));

test('Chromium splits only needed features and actual change reaches audience plan',()=>{
  assert.equal(report.pass,true);
  const [left,right]=report.evidence;
  const [browse,plan,update]=right.samples;
  assert.equal(right.manifest.mode,'split');
  assert.ok(report.comparison.homeGzipDelta<0);
  assert.equal(browse.observed.browse.total,33);
  assert.deepEqual(browse.observed.browse.subset,['curator','patterns','closing']);
  assert.deepEqual(plan.observed.plan,['opening','curator']);
  assert.equal(browse.deskFacts,null);
  const scripts=sample=>sample.guestFacts.resources.filter(entry=>entry.name.endsWith('.js')).map(entry=>entry.name);
  assert.deepEqual(scripts(browse),[right.manifest.entry]);
  assert.ok(scripts(plan).includes(right.manifest.features.plan));
  assert.ok(!scripts(plan).includes(right.manifest.features.dispatch));
  assert.ok(!scripts(update).includes(right.manifest.features.dispatch));
  assert.ok(update.deskFacts.resources.some(item=>item.name===right.manifest.features.dispatch&&item.stage==='dispatch'));
  assert.equal(update.observed.updated.issue,'travel');
  assert.equal(update.observed.updated.version,'2');
  assert.match(update.observed.updated.session,/09:15–09:42/);
  assert.ok(update.propagationMs>0);
  assert.equal(update.live.changes,2);
  assert.equal(update.live.connections,2);
  assert.ok(update.requests.some(request=>request.path==='/api/change'&&request.method==='POST'&&request.status===200));
  for(const [i,item] of right.samples.entries()) {
    assert.deepEqual(item.observed,left.samples[i].observed);
    assert.ok(item.guestFacts.navigation>0);
    assert.equal(item.build,right.manifest.id);
  }
});

test('stored report validates actual evidence and reports tighter target failures',async()=>{
  assert.deepEqual(JSON.parse(await readFile(path.join(output,'report.json'),'utf8')),report);
  assert.equal(await readFile(path.join(output,'summary.txt'),'utf8'),headline(report));
  assert.deepEqual(validateReport(report),report.results);
  assert.ok((await readdir(folder)).every(file=>!file.startsWith('.festival-report-')));
  const original=report.evidence[1];
  const specs=report.results[1].cases.map(item=>item.spec);
  assert.equal(judge(original.manifest,specs,original.samples,{homeBytes:1}).pass,false);
  assert.throws(()=>judge(original.manifest,specs,[...original.samples,original.samples[0]],{}),/重复/);
  const changed=structuredClone(report);
  changed.pass=!changed.pass;
  assert.throws(()=>validateReport(changed),/总体结论/);
  const incorrect=structuredClone(report);
  incorrect.evidence[0].samples[0].guestFacts.resources.find(item=>item.name.endsWith('.js')).stage='idle';
  assert.throws(()=>validateReport(incorrect),/归属/);
  const fakeTime=structuredClone(report);
  fakeTime.evidence[0].samples[0].guestFacts.descriptions[0].elapsed=0;
  assert.throws(()=>validateReport(fakeTime),/耗时/);
  const blocking=structuredClone(report);
  blocking.evidence[0].samples[0].guestFacts.blocking++;
  assert.throws(()=>validateReport(blocking),/阻塞/);
  const discrepancy=structuredClone(original.samples);
  discrepancy[1].observed.plan.pop();
  assert.throws(()=>paired(...report.results,report.evidence[0].samples,discrepancy),/业务行为/);
  assert.equal(percentile([3,1,5,0],.5),1);
  assert.throws(()=>percentile([],1),/分位/);
  assert.throws(()=>percentile([3,4],0),/分位/);
});

test('actual visitor downloads a current calendar and live change prevents stale repeating export',async()=>{
  const directory=path.join(folder,'calendar');
  await build(directory);
  const service=await startVenue(directory);
  const browser=await startChromium();
  try {
    const page=await browser.newPage({acceptDownloads:true});
    await page.goto(service.url);
    await page.waitForFunction(()=>document.body.dataset.live==='online');
    await page.locator('[data-pick="opening"]').click();
    await page.locator('[data-pick="curator"]').click();
    await page.locator('#plan-open').click();
    assert.equal(await page.locator('#itinerary').getAttribute('data-possible'),'true');
    const next=page.waitForEvent('download');
    await page.locator('#calendar-export').click();
    const download=await next;
    assert.equal(download.suggestedFilename(),'festival-2026-11-22.ics');
    const calendar=await readFile(await download.path(),'utf8');
    assert.match(calendar,/SEQUENCE:1/);
    assert.equal((calendar.match(/BEGIN:VEVENT/g)||[]).length,2);
    assert.equal(await page.locator('#calendar-status').textContent(),'已导出当前赛程计划。');
    service.board.apply({version:1,id:'curator',start:555,end:582,reason:'提前开场'});
    await page.locator('#itinerary[data-possible="false"]').waitFor();
    assert.equal(await page.locator('#calendar-export').isDisabled(),true);
    await page.locator('#tool-close').click();
    assert.equal(await page.locator('#tool').isHidden(),true);
    await page.reload();
    await page.waitForFunction(()=>document.body.dataset.ready==='true');
    await page.locator('#plan-open').click();
    assert.equal(await page.locator('#itinerary').getAttribute('data-selected'),'2');
    assert.equal(await page.locator('#itinerary').getAttribute('data-possible'),'false');
    assert.equal(await page.locator('#dispatch-open').count(),0);
  } finally {
    await browser.close();
    await service.stop();
  }
});

test('slow data delivery is measured in real home phase with same visible programme',async()=>{
  const directory=path.join(folder,'slower');
  await build(directory);
  const browser=await startChromium();
  try {
    const spec=normalize({name:'slow-delivery',kind:'browse',dataDelay:200,extra:50,width:430,height:750});
    const sample=await perform(browser,directory,spec,1);
    assert.equal(sample.observed.browse.total,59);
    assert.equal(sample.live.connections,1);
    assert.ok(sample.guestFacts.descriptions[0].elapsed>=190);
    const data=sample.guestFacts.resources.find(item=>item.name==='api/program');
    assert.equal(data.stage,'home');
    assert.ok(data.transfer>1000);
  } finally { await browser.close(); }
});
