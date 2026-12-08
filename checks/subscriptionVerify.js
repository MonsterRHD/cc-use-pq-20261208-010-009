import {mkdtemp,mkdir,writeFile,rm,readdir} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {build,buildImpact} from '../release/bundle.js';
import {startVenue} from '../schedule/http.js';
import {startChromium} from './browser.js';

function stamp() {
  return new Date().toISOString().replace(/[:.]/g,'-').slice(0,19);
}

function hhmm(minutes) {
  return String(Math.floor(minutes / 60)).padStart(2,'0') + ':' + String(minutes % 60).padStart(2,'0');
}

function unescapeIcs(value) {
  return String(value).replace(/\\n/g,'\n').replace(/\\,/g,',').replace(/\\;/g,';').replace(/\\\\/g,'\\');
}

// 解析折叠后的 ICS，提取每个 VEVENT 的身份与状态，供核验与记录。
export function parseIcs(text) {
  const unfolded = text.replace(/\r\n[ \t]/g,'');
  const header = {};
  for (const line of unfolded.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0 || line.startsWith('BEGIN') || line.startsWith('END')) continue;
    const key = line.slice(0,colon).split(';')[0];
    if (key.startsWith('X-FESTIVAL')) header[key] = line.slice(colon + 1);
  }
  const events = [];
  for (const part of unfolded.split('BEGIN:VEVENT').slice(1)) {
    const body = part.split('END:VEVENT')[0];
    const props = {};
    for (const line of body.split('\r\n')) {
      const colon = line.indexOf(':');
      if (colon < 0) continue;
      const key = line.slice(0,colon).split(';')[0];
      if (!(key in props)) props[key] = line.slice(colon + 1);
    }
    events.push({
      uid:props.UID ?? null,
      sequence:Number(props.SEQUENCE ?? 0),
      status:props.STATUS ?? 'CONFIRMED',
      start:props.DTSTART ?? null,
      end:props.DTEND ?? null,
      summary:unescapeIcs(props.SUMMARY ?? ''),
      location:unescapeIcs(props.LOCATION ?? ''),
      state:props['X-FESTIVAL-STATE'] ?? 'scheduled',
      withdrawn:props['X-FESTIVAL-WITHDRAWN'] ?? null,
      issue:props['X-FESTIVAL-PLAN-ISSUE'] ?? null,
      description:unescapeIcs(props.DESCRIPTION ?? ''),
    });
  }
  return {header,events};
}

function createCalendarClient(serverUrl,icsDir,refreshes) {
  const etags = new Map();
  async function refresh(group,label,{conditional = true} = {}) {
    const previous = refreshes.filter(item => item.group === group.key).at(-1);
    const waitMs = previous ? Math.round((performance.now() - previous.endedAt) * 100) / 100 : null;
    const etag = etags.get(group.id) ?? null;
    const headers = {};
    if (conditional && etag) headers['If-None-Match'] = etag;
    const at = new Date();
    const t0 = performance.now();
    const response = await fetch(serverUrl + group.url,{headers});
    const durationMs = Math.round((performance.now() - t0) * 100) / 100;
    const buffer = Buffer.from(await response.arrayBuffer());
    const endedAt = performance.now();
    const responseEtag = response.headers.get('etag');
    const entry = {
      group:group.key,label,at:at.toISOString(),waitMs,durationMs,
      status:response.status,conditional:Boolean(headers['If-None-Match']),
      requestEtag:etag,responseEtag,bodyBytes:buffer.length,
      contentLength:Number(response.headers.get('content-length') ?? buffer.length),
      events:[],savedFile:null,sha256:null,
    };
    if (response.status === 200) {
      etags.set(group.id,responseEtag);
      const text = buffer.toString('utf8');
      const parsed = parseIcs(text);
      entry.events = parsed.events.map(event => ({
        uid:event.uid,sequence:event.sequence,status:event.status,start:event.start,end:event.end,
        summary:event.summary,location:event.location,state:event.state,withdrawn:event.withdrawn,
        issue:event.issue,description:event.description,
      }));
      entry.sha256 = createHash('sha256').update(text).digest('hex');
      const file = label + '.ics';
      await writeFile(path.join(icsDir,file),text);
      entry.savedFile = 'ics/' + file;
    } else if (response.status !== 304) {
      entry.error = buffer.toString('utf8').slice(0,300);
    }
    entry.endedAt = endedAt;
    refreshes.push(entry);
    return entry;
  }
  return {refresh,etags};
}

async function postJson(url,value) {
  const response = await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return {status:response.status,body};
}

function mdCell(value) {
  return String(value ?? '').replaceAll('|','\\|').replace(/\r?\n/g,'<br>');
}

function renderMarkdown(record) {
  const lines = [];
  lines.push('# 本地日历订阅两组核验记录');
  lines.push('');
  lines.push('- 时间：' + record.at);
  lines.push('- 结论：**' + (record.pass ? '全部断言通过 ✅' : '存在失败 ❌') + '**');
  if (record.error) lines.push('- 异常：' + record.error.message);
  lines.push('- 构建：`' + (record.build?.id ?? '—') + '`（' + (record.build?.mode ?? '—') +
    '，入口 `' + (record.build?.entry ?? '—') + '`）');
  lines.push('- 订阅编辑块：`' + (record.build?.features?.subscriptions ?? '—') + '`（首屏不加载）');
  lines.push('- 服务：' + record.server?.url);
  lines.push('');
  lines.push('## 两组订阅');
  lines.push('');
  lines.push('| 组 | 名称 | 稳定地址（路径） | 初始场次 |');
  lines.push('| --- | --- | --- | --- |');
  for (const group of record.groups) {
    lines.push('| ' + group.key + ' | ' + group.name + ' | `' + group.url + '` | ' + group.initialIds.join(', ') + ' |');
  }
  lines.push('');
  lines.push('## 时间线：页面变更与日历刷新');
  lines.push('');
  lines.push('| 步骤 | 场务变更 | 页面收到（版本/传播 ms） | 日历刷新 | 状态/传输 | 关键日历内容 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const step of record.timeline) {
    const refreshText = step.refreshes.map(r => r.group + '·' + r.label + ' → ' + r.status).join('<br>') || '—';
    const transferText = step.refreshes.map(r => r.group + ':' + r.bodyBytes + 'B/' + r.durationMs + 'ms' +
      (r.waitMs !== null ? '/等' + r.waitMs + 'ms' : '')).join('<br>') || '—';
    lines.push('| ' + mdCell(step.title) + ' | ' + mdCell(step.change) + ' | v' + step.version + ' / ' +
      step.propagationMs + 'ms | ' + refreshText + ' | ' + transferText + ' | ' + mdCell(step.keyContent) + ' |');
  }
  lines.push('');
  lines.push('## 页面里收到的变更（真实观众页 SSE + 订阅面板日志）');
  lines.push('');
  for (const change of record.page?.changes ?? []) {
    lines.push('### 赛程 v' + change.version + '（场务操作到观众页更新 ' + change.propagationMs + 'ms）');
    lines.push('');
    lines.push('- 赛程页最新变更区 `#program-updates` 文本：');
    lines.push('  > ' + mdCell(change.updatesText));
    lines.push('- 订阅面板变更日志 `#sub-page-events`：');
    for (const event of change.eventLog ?? []) lines.push('  - v' + event.version + ' ' + mdCell(event.text));
    lines.push('- A 卡片核对行：' + mdCell(change.cardA));
    lines.push('- B 卡片核对行：' + mdCell(change.cardB));
    lines.push('');
  }
  lines.push('## 日历客户端刷新明细（含条件请求）');
  lines.push('');
  lines.push('| 组 | 标签 | 时刻 | 条件请求 | 状态 | 响应体字节 | Content-Length | 往返 ms | 距上次刷新 ms | 保存文件 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of record.calendar.refreshes) {
    lines.push('| ' + r.group + ' | ' + r.label + ' | ' + r.at + ' | ' + (r.conditional ? 'If-None-Match' : '全量') +
      ' | ' + r.status + ' | ' + r.bodyBytes + ' | ' + r.contentLength + ' | ' + r.durationMs + ' | ' +
      (r.waitMs ?? '—') + ' | ' + (r.savedFile ?? '—') + ' |');
  }
  lines.push('');
  lines.push('## 一次性导出规则保持不变');
  lines.push('');
  lines.push('| 用例 | 请求 | 结果 |');
  lines.push('| --- | --- | --- |');
  for (const item of record.exportChecks) {
    lines.push('| ' + item.name + ' | `' + item.request + '` | ' + item.status + ' ' + item.detail + ' |');
  }
  lines.push('');
  lines.push('## 独立性、关页与重开');
  lines.push('');
  for (const item of record.independence) lines.push('- ' + item);
  lines.push('');
  lines.push('## 首屏按需加载证据');
  lines.push('');
  lines.push('- 打开订阅功能前首页加载的 JS：`' + (record.page.homeJsRequests ?? []).join(', ') + '`');
  lines.push('- 打开后加载的订阅块：`' + (record.page.subChunkRequest ?? '—') + '`');
  lines.push('- 订阅块资源计时：' + JSON.stringify(record.page.subChunkTiming ?? null));
  lines.push('');
  lines.push('## 断言清单');
  lines.push('');
  for (const assertion of record.assertions) {
    const detail = assertion.detail ? ' — ' + mdCell(assertion.detail).slice(0,600) : '';
    lines.push((assertion.ok ? '✅ ' : '❌ ') + mdCell(assertion.name) + detail);
  }
  lines.push('');
  lines.push('## 浏览器截图');
  lines.push('');
  for (const shot of record.screenshots ?? []) lines.push('- `' + shot.file + '` — ' + shot.label);
  lines.push('');
  lines.push('## 原始日历文件');
  lines.push('');
  const files = record.icsFiles ?? [];
  for (const file of files) lines.push('- `' + file + '`');
  lines.push('');
  lines.push('复现：`npm run verify:subs`（或 `node festival.js subscriptions --output reports`）。');
  return lines.join('\n') + '\n';
}

export async function runSubscriptionVerification({output = 'reports'} = {}) {
  const directory = path.resolve(output,'subscriptions-' + stamp());
  const icsDir = path.join(directory,'ics');
  const shotDir = path.join(directory,'screenshots');
  await mkdir(icsDir,{recursive:true});
  await mkdir(shotDir,{recursive:true});
  const evidence = {
    schema:1,at:new Date().toISOString(),finishedAt:null,pass:false,directory,
    build:null,server:null,groups:[],timeline:[],
    page:{homeJsRequests:[],subChunkRequest:null,subChunkTiming:null,traffic:[],changes:[],errors:[]},
    calendar:{refreshes:[]},exportChecks:[],independence:[],assertions:[],icsFiles:[],
    serverRequests:[],error:null,screenshots:[],
  };
  const shoot = async (target,name,label) => {
    const file = name + '.png';
    await target.screenshot({path:path.join(shotDir,file),fullPage:true});
    evidence.screenshots.push({file:'screenshots/' + file,label});
  };
  const assert = (name,condition,detail='') => {
    const ok = Boolean(condition);
    evidence.assertions.push({name,ok,detail:typeof detail === 'string' ? detail : JSON.stringify(detail)});
    if (!ok) throw new Error('核验断言失败：' + name + (detail ? ' ' + JSON.stringify(detail) : ''));
  };
  const buildHome = await mkdtemp(path.join(os.tmpdir(),'festival-subs-'));
  let browser,server,context,page,desk,page2;
  let failure = null;
  try {
    const buildDir = path.join(buildHome,'split');
    const manifest = await build(buildDir,'split');
    evidence.build = {
      id:manifest.id,mode:manifest.mode,entry:manifest.entry,features:manifest.features,
      impact:buildImpact(manifest),
    };
    server = await startVenue(buildDir);
    evidence.server = {url:server.url};

    browser = await startChromium();
    context = await browser.newContext({viewport:{width:1280,height:900}});
    await context.grantPermissions(['clipboard-read','clipboard-write']);

    const attach = (p,bucket) => {
      p.on('pageerror',error => bucket.errors.push('pageerror: ' + error.message));
      p.on('response',response => {
        if (response.status() >= 400) bucket.errors.push(response.status() + ' ' + response.url());
      });
      p.on('request',request => {
        const url = request.url();
        if (url.includes('/chunks/') || url.endsWith('/festival.css')) {
          bucket.chunkRequests ??= [];
          bucket.chunkRequests.push({method:request.method(),path:new URL(url).pathname});
        }
      });
      p.on('response',response => {
        const url = response.url();
        if (url.includes('/api/subscriptions') || url.includes('/api/calendar') || url.includes('/api/change')) {
          bucket.traffic.push({method:response.request().method(),path:new URL(url).pathname,
            status:response.status(),contentLength:Number(response.headers()['content-length'] ?? 0)});
        }
      });
    };
    page = await context.newPage();
    page.setDefaultTimeout(15000);
    attach(page,evidence.page);

    await page.goto(server.url + '/',{waitUntil:'domcontentloaded'});
    await page.waitForFunction(() => document.body.dataset.ready === 'true');
    await page.waitForFunction(() => document.body.dataset.live === 'online');

    const homeJs = evidence.page.chunkRequests.filter(item => item.path.endsWith('.js')).map(item => item.path);
    evidence.page.homeJsRequests = homeJs;
    const entryName = manifest.entry.split('/').pop();
    assert('只看日程首页时仅加载入口脚本',homeJs.length === 1 && homeJs[0] === '/' + manifest.entry,
      JSON.stringify(homeJs));
    assert('首页不加载订阅编辑块',!homeJs.some(item => item.includes('subscriptions-')),JSON.stringify(homeJs));
    assert('首页也不加载计划/场务功能块',!homeJs.some(item => item.includes('planner-') || item.includes('dispatch-')));

    await page.locator('#subscriptions-open').click();
    await page.locator('#subscription-manager').waitFor();
    await page.locator('#sub-create-form').waitFor();
    const subChunkName = manifest.features.subscriptions.split('/').pop();
    await page.waitForFunction(chunk => performance.getEntriesByType('resource')
      .some(entry => entry.name.includes(chunk)),subChunkName);
    evidence.page.subChunkRequest = evidence.page.chunkRequests.map(i=>i.path)
      .find(path => path.includes(subChunkName)) ?? null;
    assert('点击订阅后才加载 subscriptions 功能块',Boolean(evidence.page.subChunkRequest),subChunkName);
    evidence.page.subChunkTiming = await page.evaluate(chunk => {
      const entry = performance.getEntriesByType('resource').find(item => item.name.includes(chunk));
      return entry ? {transferSize:entry.transferSize,encodedBodySize:entry.encodedBodySize,
        decodedBodySize:entry.decodedBodySize,durationMs:Math.round(entry.duration*100)/100} : null;
    },subChunkName);

    async function createGroup({name,ids}) {
      await page.locator('#sub-create-name').fill(name);
      const boxes = page.locator('#sub-create-choices input[data-sub-choice]');
      const total = await boxes.count();
      for (let i = 0; i < total; i++) {
        const box = boxes.nth(i);
        if (await box.isChecked()) await box.uncheck();
      }
      for (const id of ids) await page.locator('#sub-create-choices input[data-sub-choice="' + id + '"]').check();
      const responsePromise = page.waitForResponse(response =>
        response.url().endsWith('/api/subscriptions') && response.request().method() === 'POST');
      await page.locator('#sub-create-submit').click();
      const response = await responsePromise;
      const desc = await response.json();
      await page.waitForFunction(({id,version}) =>
        document.querySelector(`[data-sub-card="${id}"] [data-sub-sync]`)?.dataset.version === String(version),
        {id:desc.id,version:1});
      const urlValue = await page.locator(`[data-sub-card="${desc.id}"] [data-sub-url]`).inputValue();
      return {...desc,urlValue};
    }

    const A = await createGroup({name:'一组·改期仍可赶到',ids:['opening','curator']});
    const B = await createGroup({name:'二组·改期冲突伴随取消',ids:['opening','curator','patterns']});
    evidence.groups.push({key:'A',id:A.id,name:A.name,url:A.url,absoluteUrl:A.urlValue,initialIds:['opening','curator']});
    evidence.groups.push({key:'B',id:B.id,name:B.name,url:B.url,absoluteUrl:B.urlValue,initialIds:['opening','curator','patterns']});
    assert('两组订阅获得不同的稳定 id',A.id !== B.id);
    assert('A 卡片显示 2 场',await page.locator(`[data-sub-card="${A.id}"] [data-sub-item]`).count() === 2);
    assert('B 卡片显示 3 场',await page.locator(`[data-sub-card="${B.id}"] [data-sub-item]`).count() === 3);
    assert('两组初始均可行',
      (await page.locator(`[data-sub-card="${A.id}"]`).getAttribute('data-sub-possible')) === 'true' &&
      (await page.locator(`[data-sub-card="${B.id}"]`).getAttribute('data-sub-possible')) === 'true');
    await shoot(page,'01-two-groups-created','两组订阅创建后：固定地址、状态与勾选编辑器');

    const client = createCalendarClient(server.url,icsDir,evidence.calendar.refreshes);
    const gA = {key:'A',id:A.id,url:A.url};
    const gB = {key:'B',id:B.id,url:B.url};
    const aApi = server.url + '/api/subscriptions/' + A.id;
    const bApi = server.url + '/api/subscriptions/' + B.id;
    const a0 = await client.refresh(gA,'A-01-initial-v1',{conditional:false});
    const b0 = await client.refresh(gB,'B-01-initial-v1',{conditional:false});
    evidence.icsFiles.push(a0.savedFile,b0.savedFile);
    assert('A 初始日历含 2 个 VEVENT',a0.events.length === 2,JSON.stringify(a0.events.map(e=>e.uid)));
    assert('B 初始日历含 3 个 VEVENT',b0.events.length === 3);
    const curatorUid = '2026-11-22.curator@festival.local';
    assert('初始 UID 跟随场次身份',a0.events.find(e=>e.uid === curatorUid)?.start === '20261122T013000Z');
    const a304 = await client.refresh(gA,'A-02-unchanged-304');
    const b304 = await client.refresh(gB,'B-02-unchanged-304');
    assert('无变化的 A 刷新返回 304 且不传日历体',a304.status === 304 && a304.bodyBytes === 0);
    assert('无变化的 B 刷新返回 304 且不传日历体',b304.status === 304 && b304.bodyBytes === 0);

    // 真实场务页面：打开 /desk 并通过表单发布变更。
    desk = await context.newPage();
    desk.setDefaultTimeout(15000);
    attach(desk,{errors:evidence.page.errors,traffic:[],chunkRequests:[]});
    await desk.goto(server.url + '/desk',{waitUntil:'domcontentloaded'});
    await desk.waitForFunction(() => document.body.dataset.ready === 'true');
    await desk.waitForFunction(() => document.body.dataset.live === 'online');

    async function publish(change) {
      await desk.locator('#dispatch-open').click();
      await desk.locator('#dispatch-session').selectOption(change.id);
      if (change.stage) await desk.locator('#dispatch-stage').selectOption(change.stage);
      if (change.start !== undefined) await desk.locator('#dispatch-start').fill(hhmm(change.start));
      if (change.end !== undefined) await desk.locator('#dispatch-end').fill(hhmm(change.end));
      if (change.state) await desk.locator('#dispatch-state').selectOption(change.state);
      await desk.locator('#dispatch-reason').fill(change.reason);
      const started = performance.now();
      const responsePromise = desk.waitForResponse(response =>
        response.url().endsWith('/api/change') && response.request().method() === 'POST');
      await desk.locator('#dispatch-submit').click();
      const response = await responsePromise;
      const body = await response.json();
      await desk.locator('#dispatch-result[data-published="' + body.version + '"]').waitFor();
      await page.waitForFunction(version =>
        document.querySelector('#program-updates')?.dataset.version === String(version),body.version,{timeout:10000});
      const propagationMs = Math.round(performance.now() - started);
      await page.waitForFunction(({ids,version}) => ids.every(id =>
        document.querySelector(`[data-sub-card="${id}"] [data-sub-sync]`)?.dataset.version === String(version)),
        {ids:[A.id,B.id],version:body.version},{timeout:10000});
      const updatesText = await page.locator('#program-updates').innerText();
      const eventLog = await page.locator('#sub-page-events li').evaluateAll(items =>
        items.map(item => ({version:item.dataset.subEventVersion,text:item.textContent})));
      const cardA = await page.locator(`[data-sub-card="${A.id}"] [data-sub-sync]`).innerText();
      const cardB = await page.locator(`[data-sub-card="${B.id}"] [data-sub-sync]`).innerText();
      evidence.page.changes.push({version:body.version,at:new Date().toISOString(),change,
        propagationMs,updatesText,eventLog:[...eventLog],cardA,cardB});
      return {body,propagationMs,updatesText,eventLog};
    }

    // 步骤 1：curator 改期并换馆到演示庭院，opening→curator 仍可赶到。
    const step1 = await publish({id:'curator',stage:'court',start:580,end:622,
      reason:'交流展导览移至演示庭院并推迟开场'});
    const rA2 = await client.refresh(gA,'A-03-reachable-move-v2');
    evidence.icsFiles.push(rA2.savedFile);
    assert('A 改期刷新为 200 且内容变化',rA2.status === 200 && rA2.sha256 !== a0.sha256);
    const curatorA2 = rA2.events.find(e => e.uid === curatorUid);
    assert('改期换馆后仍是同一 UID',curatorA2 && curatorA2.uid === curatorUid);
    assert('同一日历条目更新为新时间 09:40–10:22（UTC 01:40–02:22）',
      curatorA2.start === '20261122T014000Z' && curatorA2.end === '20261122T022200Z',JSON.stringify(curatorA2));
    assert('同一日历条目更新为新场馆：演示庭院',curatorA2.location === '演示庭院');
    assert('SEQUENCE 随版本抬到 2',curatorA2.sequence === 2);
    const openingA2 = rA2.events.find(e => e.uid === '2026-11-22.opening@festival.local');
    assert('未变更场次保持原时间场馆',openingA2.start === '20261122T003000Z' && openingA2.location === '竞赛大厅');
    const descA2 = await (await fetch(aApi)).json();
    assert('A 改期后步行仍可行（hall→court 8 分钟，间隔 30）',descA2.possible === true && descA2.counts.conflicts === 0,
      JSON.stringify(descA2.failures));
    assert('页面 A 卡片标记可行',await page.locator(`[data-sub-card="${A.id}"][data-sub-possible="true"]`).count() === 1);
    const rA3 = await client.refresh(gA,'A-04-after-v2-304');
    assert('A 再次条件刷新 304',rA3.status === 304 && rA3.bodyBytes === 0);
    const rB2 = await client.refresh(gB,'B-03-v2-shared-move');
    evidence.icsFiles.push(rB2.savedFile);
    assert('B 同步收到 curator 换馆',rB2.events.find(e=>e.uid===curatorUid)?.location === '演示庭院');
    evidence.timeline.push({
      title:'1. curator 改期+换馆（仍可赶到）',version:2,propagationMs:step1.propagationMs,
      change:'curator → 演示庭院 09:40–10:22（v1 交流展厅 09:30–10:12）',
      refreshes:[rA2,rA3,rB2],
      keyContent:'A 组 curator 同 UID：SEQUENCE 1→2，DTSTART 20261122T014000Z，LOCATION 演示庭院；' +
        'opening 08:30 竞赛大厅不变；核对 possible=true（间隔 30 分钟 ≥ 步行 8 分钟）。',
    });

    // 步骤 2：curator 改回交流展厅 09:15–09:42，与 opening 形成步行冲突。
    const step2 = await publish({id:'curator',stage:'gallery',start:555,end:582,
      reason:'为配合直播临时改回交流展厅并提前'});
    await page.locator(`[data-sub-card="${B.id}"] [data-sub-item="curator"][data-issue="travel"]`).waitFor();
    const conflictText = await page.locator(`[data-sub-card="${B.id}"] [data-sub-item="curator"]`).innerText();
    assert('页面 B 卡片显示步行冲突明细',conflictText.includes('预留 5 分钟') && conflictText.includes('14 分钟'),conflictText);
    const rB3 = await client.refresh(gB,'B-04-conflict-v3');
    evidence.icsFiles.push(rB3.savedFile);
    const curatorB3 = rB3.events.find(e => e.uid === curatorUid);
    assert('冲突时订阅仍输出真实新时间（不报错、不省条目）',
      rB3.status === 200 && rB3.events.length === 3 &&
      curatorB3.start === '20261122T011500Z' && curatorB3.end === '20261122T014200Z' &&
      curatorB3.location === '交流展厅' && curatorB3.sequence === 3);
    const descB3 = await (await fetch(bApi)).json();
    assert('B 核对状态为不可行且失败码 travel（gap5/required14）',
      descB3.possible === false && descB3.failures.some(f => f.code === 'travel' && f.gap === 5 && f.required === 14),
      JSON.stringify(descB3.failures));
    // 一次性导出继续执行旧规则。
    const staleExport = await postJson(server.url + '/api/calendar',
      {version:2,ids:['opening','curator','patterns'],stepFree:false});
    evidence.exportChecks.push({name:'过期版本导出',request:'POST /api/calendar version=2',
      status:staleExport.status,detail:staleExport.body?.error ?? ''});
    assert('旧规则：赛程版本过期的导出返回 409',staleExport.status === 409);
    const blockedExport = await postJson(server.url + '/api/calendar',
      {version:3,ids:['opening','curator','patterns'],stepFree:false});
    evidence.exportChecks.push({name:'冲突计划导出',request:'POST /api/calendar v3 三场均选',
      status:blockedExport.status,detail:blockedExport.body?.error ?? ''});
    assert('旧规则：步行冲突的可行计划导出仍返回 422',blockedExport.status === 422);
    const okExport = await postJson(server.url + '/api/calendar',
      {version:3,ids:['patterns'],stepFree:false});
    evidence.exportChecks.push({name:'当前可行计划导出',request:'POST /api/calendar v3 仅 patterns',
      status:okExport.status,detail:typeof okExport.body === 'string'
        ? ('VEVENT ' + (okExport.body.match(/BEGIN:VEVENT/g) ?? []).length + ' 个, SEQUENCE:3=' + okExport.body.includes('SEQUENCE:3'))
        : JSON.stringify(okExport.body)});
    assert('旧规则：当前版本且可行的导出仍成功',okExport.status === 200 &&
      typeof okExport.body === 'string' && okExport.body.includes('SEQUENCE:3') &&
      (okExport.body.match(/BEGIN:VEVENT/g) ?? []).length === 1);
    const rA4 = await client.refresh(gA,'A-05-v3-shared-conflict');
    evidence.icsFiles.push(rA4.savedFile);
    const descA3 = await (await fetch(aApi)).json();
    assert('共享场次使 A 同时进入冲突，但 A 订阅照常输出',rA4.status === 200 && descA3.possible === false);
    evidence.timeline.push({
      title:'2. curator 提前改回展厅 → 步行冲突',version:3,propagationMs:step2.propagationMs,
      change:'curator → 交流展厅 09:15–09:42（与 opening 08:30–09:10 间隔仅 5 分钟 < hall→gallery 14）',
      refreshes:[rB3,rA4],
      keyContent:'B 订阅仍含 3 个 VEVENT，curator 同 UID 更新为 20261122T011500Z/20261122T014200Z、' +
        'LOCATION 交流展厅、SEQUENCE 3，X-FESTIVAL-PLAN-POSSIBLE:false；页面给出 gap 5/required 14。' +
        '一次性 /api/calendar 对同组返回 422，过期版本返回 409，可行子集仍 200。',
    });

    // 步骤 3：取消 patterns —— 改期冲突伴随赛事取消。
    const step3 = await publish({id:'patterns',state:'cancelled',
      reason:'传统纹样分享因展品检修，本场取消'});
    await page.locator(`[data-sub-card="${B.id}"] [data-sub-item="patterns"][data-state="cancelled"]`).waitFor();
    const cancelDom = await page.locator(`[data-sub-card="${B.id}"] [data-sub-item="patterns"]`).innerText();
    assert('页面 B 把 patterns 明确标为赛事取消并显示缘由',
      cancelDom.includes('赛事取消') && cancelDom.includes('展品检修'),cancelDom);
    assert('冲突条目在取消后仍保留在 B 卡片',
      await page.locator(`[data-sub-card="${B.id}"] [data-sub-item="curator"][data-issue="travel"]`).count() === 1);
    const rB4 = await client.refresh(gB,'B-05-conflict-plus-cancel-v4');
    evidence.icsFiles.push(rB4.savedFile);
    const patternsB4 = rB4.events.find(e => e.uid === '2026-11-22.patterns@festival.local');
    assert('取消场次没有被省掉，而是同 UID 下发 CANCELLED',
      patternsB4 && patternsB4.status === 'CANCELLED' && patternsB4.state === 'cancelled' &&
      patternsB4.sequence === 4 && patternsB4.description.includes('展品检修'),
      JSON.stringify(patternsB4));
    const curatorB4 = rB4.events.find(e => e.uid === curatorUid);
    assert('取消伴随冲突时，改期条目仍是真实的新状态',
      curatorB4.status === 'CONFIRMED' && curatorB4.start === '20261122T011500Z');
    const descB4 = await (await fetch(bApi)).json();
    assert('B 核对同时记录 1 取消 + 1 冲突',
      descB4.counts.cancelled === 1 && descB4.counts.conflicts === 1 && descB4.possible === false,
      JSON.stringify(descB4.counts));
    const rB5 = await client.refresh(gB,'B-06-after-v4-304');
    assert('B 无新变化条件刷新 304',rB5.status === 304 && rB5.bodyBytes === 0);
    evidence.timeline.push({
      title:'3. patterns 取消（冲突伴随取消）',version:4,propagationMs:step3.propagationMs,
      change:'patterns（传统纹样分享 11:25–12:10 交流展厅）状态改为 cancelled，缘由：展品检修',
      refreshes:[rB4,rB5],
      keyContent:'B 的 patterns 同 UID 输出 STATUS:CANCELLED、SEQUENCE 4、DESCRIPTION 含取消缘由与 ' +
        'X-FESTIVAL-STATE:cancelled；curator 保留冲突新时间；VCALENDAR X-FESTIVAL-PLAN-POSSIBLE:false。',
    });
    await shoot(page,'02-b-conflict-plus-cancel-v4','v4 后 B 组同时显示步行冲突与赛事取消');

    // 步骤 4：在页面里调整 A 组选项（移出 opening），地址必须不变，B 组不受影响。
    const urlBeforeA = await page.locator(`[data-sub-card="${A.id}"] [data-sub-url]`).inputValue();
    await page.locator(`[data-sub-card="${A.id}"] [data-sub-edit-choice="opening"]`).uncheck();
    await page.locator(`[data-sub-card="${A.id}"] [data-sub-save]`).click();
    await page.waitForFunction(id =>
      document.querySelector(`[data-sub-card="${id}"]`)?.dataset.subRev === '2',A.id);
    await page.locator(`[data-sub-card="${A.id}"] [data-sub-edit-status][data-saved="true"]`).waitFor();
    const urlAfterA = await page.locator(`[data-sub-card="${A.id}"] [data-sub-url]`).inputValue();
    assert('修改 A 的选项后订阅地址保持可用且不变',urlBeforeA === urlAfterA && urlAfterA === A.urlValue,
      urlBeforeA + ' vs ' + urlAfterA);
    assert('A 卡片版本号 rev 升到 2',await page.locator(`[data-sub-card="${A.id}"]`).getAttribute('data-sub-rev') === '2');
    const rA5 = await client.refresh(gA,'A-06-remove-opening-user');
    evidence.icsFiles.push(rA5.savedFile);
    assert('A 选项变化后条件刷新拿到新日历（非 304）',rA5.status === 200);
    const openingA5 = rA5.events.find(e => e.uid === '2026-11-22.opening@festival.local');
    assert('用户移出的场次以用户撤回墓碑（CANCELLED + user-removed）出现在同一地址',
      openingA5 && openingA5.status === 'CANCELLED' && openingA5.withdrawn === 'user-removed' &&
      openingA5.description.includes('移出订阅'),JSON.stringify(openingA5));
    assert('A 保留的 curator 仍在日历中',rA5.events.some(e => e.uid === curatorUid && e.status === 'CONFIRMED'));
    const rA6 = await client.refresh(gA,'A-07-after-removal-304');
    assert('A 保存后再次条件刷新 304',rA6.status === 304 && rA6.bodyBytes === 0);
    // B 的 ETag 仍对应 v4 内容；A 的修改不得改变 B。
    const rB6 = await client.refresh(gB,'B-07-A-edit-independence-304');
    assert('A 调整选择时 B 的条件刷新仍为 304（一组调整不影响另一组）',
      rB6.status === 304 && rB6.bodyBytes === 0,JSON.stringify({status:rB6.status,bytes:rB6.bodyBytes}));
    const rB7 = await client.refresh(gB,'B-08-full-after-A-edit',{conditional:false});
    evidence.icsFiles.push(rB7.savedFile);
    const bV4Entry = evidence.calendar.refreshes.find(r => r.label === 'B-05-conflict-plus-cancel-v4');
    assert('B 全量内容与 A 调整前逐字节一致',rB7.sha256 === bV4Entry.sha256);
    // 页面上区分两类变化。
    assert('A 卡片“已移出”区列出 opening',
      await page.locator(`[data-sub-card="${A.id}"] [data-sub-removed="opening"]`).count() === 1);
    const removedTextA = await page.locator(`[data-sub-card="${A.id}"] [data-sub-removed-list]`).innerText();
    assert('A 移出条目文案标明是用户移出而非赛事取消',removedTextA.includes('开场与规则介绍') && removedTextA.includes('移出时间'));
    assert('A 活跃场次列表不再含 opening',
      await page.locator(`[data-sub-card="${A.id}"] [data-sub-item="opening"]`).count() === 0);
    assert('A 编辑器中 opening 复选框已取消、curator 仍勾选',
      (await page.locator(`[data-sub-card="${A.id}"] [data-sub-edit-choice="opening"]`).isChecked()) === false &&
      (await page.locator(`[data-sub-card="${A.id}"] [data-sub-edit-choice="curator"]`).isChecked()) === true);
    assert('B 没有用户移出条目',await page.locator(`[data-sub-card="${B.id}"] [data-sub-removed-list] li`).count() === 0);
    const bPatternBadge = await page.locator(`[data-sub-card="${B.id}"] [data-sub-item="patterns"] .sub-badge`).innerText();
    assert('B 的 patterns 徽章为“赛事取消”，与 A 的“已移出”视觉区分',bPatternBadge === '赛事取消',bPatternBadge);
    await shoot(page,'03-removed-vs-cancelled','A 组“你已移出”与 B 组“赛事取消”两类变化同屏区分');
    evidence.independence.push('A（' + A.id.slice(0,8) + '）PATCH 移除 opening 后地址 `' + A.url + '` 不变，rev 1→2。');
    evidence.independence.push('同一时刻 B（' + B.id.slice(0,8) + '）用旧 ETag 条件刷新得到 304/0 字节，全量 ICS 哈希与 v4 完全相同。');
    evidence.independence.push('页面中 A 的 opening 归入“你已移出本订阅”，B 的 patterns 归入“赛事取消”，两类变化分别展示。');

    // 步骤 5：关闭观众页面后，服务端赛程继续变化，日历客户端无需页面即可拿到更新。
    await page.close();
    evidence.pageClosedAt = new Date().toISOString();
    const v5 = await postJson(server.url + '/api/change',
      {version:4,id:'curator',state:'cancelled',reason:'主讲嘉宾临时缺席，专家复盘安排调整'});
    assert('关页后场务变更 v5 发布成功',v5.status === 200 && v5.body.version === 5,JSON.stringify(v5.body));
    const rA7 = await client.refresh(gA,'A-08-page-closed-v5');
    evidence.icsFiles.push(rA7.savedFile);
    const curatorA5 = rA7.events.find(e => e.uid === curatorUid);
    assert('观众页面关闭期间 A 订阅仍更新：curator 同 UID 变为 CANCELLED(v5)',
      rA7.status === 200 && curatorA5.status === 'CANCELLED' && curatorA5.state === 'cancelled' &&
      curatorA5.sequence === 5 && curatorA5.description.includes('临时缺席'),JSON.stringify(curatorA5));
    assert('A 中用户移出的 opening 墓碑仍保留',rA7.events.some(e => e.uid === '2026-11-22.opening@festival.local' && e.withdrawn === 'user-removed'));
    const rB8 = await client.refresh(gB,'B-09-page-closed-v5');
    evidence.icsFiles.push(rB8.savedFile);
    const curatorB5 = rB8.events.find(e => e.uid === curatorUid);
    assert('观众页面关闭期间 B 订阅同样更新 curator 取消',
      curatorB5.status === 'CANCELLED' && curatorB5.sequence === 5);
    assert('B 的 patterns 取消条目仍在（未被省掉）',
      rB8.events.some(e => e.uid === '2026-11-22.patterns@festival.local' && e.status === 'CANCELLED'));
    evidence.independence.push('观众页面关闭后，经 HTTP 发布 v5（curator 取消）；日历客户端轮询 A/B 地址均取得 200 新内容，证明订阅更新不依赖网页。');

    // 重新打开页面（同一浏览器上下文，localStorage 保留组 id）并刷新。
    page2 = await context.newPage();
    page2.setDefaultTimeout(15000);
    const page2Bucket = {errors:[],traffic:[],chunkRequests:[]};
    attach(page2,page2Bucket);
    await page2.goto(server.url + '/',{waitUntil:'domcontentloaded'});
    await page2.waitForFunction(() => document.body.dataset.ready === 'true');
    await page2.waitForFunction(() => document.body.dataset.live === 'online');
    await page2.locator('#subscriptions-open').click();
    await page2.locator('#subscription-manager').waitFor();
    await page2.waitForFunction(({ids}) => ids.every(id =>
      document.querySelector(`[data-sub-card="${id}"] [data-sub-sync]`)?.dataset.version === '5'),
      {ids:[A.id,B.id]});
    assert('重开页面后两组订阅从本机列表恢复并核对到 v5',
      await page2.locator(`[data-sub-card="${A.id}"]`).count() === 1 &&
      await page2.locator(`[data-sub-card="${B.id}"]`).count() === 1);
    assert('重开后 A 显示 curator 赛事取消、opening 已移出',
      (await page2.locator(`[data-sub-card="${A.id}"] [data-sub-item="curator"][data-state="cancelled"]`).count()) === 1 &&
      (await page2.locator(`[data-sub-card="${A.id}"] [data-sub-removed="opening"]`).count()) === 1);
    assert('重开后 B 显示 curator 与 patterns 两场取消',
      (await page2.locator(`[data-sub-card="${B.id}"] [data-sub-item="curator"][data-state="cancelled"]`).count()) === 1 &&
      (await page2.locator(`[data-sub-card="${B.id}"] [data-sub-item="patterns"][data-state="cancelled"]`).count()) === 1);
    await page2.reload({waitUntil:'domcontentloaded'});
    await page2.waitForFunction(() => document.body.dataset.ready === 'true');
    await page2.waitForFunction(() => document.body.dataset.live === 'online');
    await page2.locator('#subscriptions-open').click();
    await page2.waitForFunction(({ids}) => ids.every(id =>
      document.querySelector(`[data-sub-card="${id}"] [data-sub-sync]`)?.dataset.version === '5'),
      {ids:[A.id,B.id]});
    const reloadDoc = page2Bucket.traffic; // 文档请求不在此监听；用请求记录补充
    evidence.page.reopenTraffic = page2Bucket.traffic;
    evidence.page.reloadObserved = true;
    evidence.independence.push('重开浏览器页面并刷新后，订阅面板凭本机保存的组 id 重新拉取状态，两组均显示 v5；刷新不丢失订阅地址。');
    await shoot(page2,'04-reopened-after-reload-v5','重开并刷新页面后，两组订阅从本机恢复并核对到 v5');
    if (evidence.page.errors.length) throw new Error('真实页面报错：' + evidence.page.errors.join('、'));
    if (page2Bucket.errors.length) throw new Error('重开页面报错：' + page2Bucket.errors.join('、'));

    evidence.serverRequests = structuredClone(server.requests.filter(item =>
      typeof item.path === 'string' && (item.path.startsWith('/api/subscriptions') ||
        item.path === '/api/calendar' || item.path === '/api/change')));
    evidence.calendar.summary = {
      refreshes:evidence.calendar.refreshes.length,
      fullFetches:evidence.calendar.refreshes.filter(r => r.status === 200).length,
      notModified:evidence.calendar.refreshes.filter(r => r.status === 304).length,
      totalBodyBytes:evidence.calendar.refreshes.reduce((sum,r) => sum + r.bodyBytes,0),
      maxDurationMs:Math.max(...evidence.calendar.refreshes.map(r => r.durationMs)),
    };
    evidence.icsFiles = [...new Set(evidence.icsFiles)];
    evidence.pass = evidence.assertions.every(item => item.ok);
  } catch (error) {
    failure = error;
    evidence.error = {message:error.message,stack:error.stack ?? ''};
  } finally {
    evidence.finishedAt = new Date().toISOString();
    evidence.pass = !failure && evidence.assertions.every(item => item.ok);
    await writeFile(path.join(directory,'record.json'),JSON.stringify(evidence,null,2) + '\n','utf8');
    await writeFile(path.join(directory,'记录.md'),renderMarkdown(evidence),'utf8');
    try { if (context) await context.close(); } catch {}
    try { if (browser) await browser.close(); } catch {}
    try { if (server) await server.stop(); } catch {}
    await rm(buildHome,{recursive:true,force:true});
  }
  if (failure) throw failure;
  return {directory,record:evidence};
}
