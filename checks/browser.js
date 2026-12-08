import {chromium} from 'playwright-core';
import {access} from 'node:fs/promises';
import {startVenue} from '../schedule/http.js';
import {filterSessions} from '../schedule/program.js';
import {observeTasks,readPageMetrics,stageFacts} from './metrics.js';

const exec = '/ms-playwright/chromium-1194/chrome-linux/chrome';
const startPhase = {name:'home',end:'program-ready'};

export async function startChromium() {
  await access(exec);
  return chromium.launch({executablePath:exec,headless:true,timeout:15000,
    args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking']});
}

function equals(actual,expected,message) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(message + ' ' + JSON.stringify(actual) + ' vs ' + JSON.stringify(expected));
  }
}

async function open(browser,server,spec,desk,errors) {
  const context = await browser.newContext({
    viewport:{width:spec.width,height:spec.height},serviceWorkers:'block',
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.on('pageerror',error => errors.push(error.message));
    page.on('response',response => {
      if (response.status() >= 400) errors.push(response.status() + ' ' + response.url());
    });
    const session = await context.newCDPSession(page);
    await session.send('Network.enable');
    await session.send('Network.setCacheDisabled',{cacheDisabled:true});
    await session.send('Network.emulateNetworkConditions',{
      offline:false,latency:spec.latency,downloadThroughput:spec.kbps * 125,uploadThroughput:spec.kbps * 125,
    });
    await session.send('Emulation.setCPUThrottlingRate',{rate:spec.cpu});
    await page.addInitScript(observeTasks);
    const response = await page.goto(server.url + (desk ? '/desk' : '/'),{waitUntil:'domcontentloaded'});
    equals(response.status(),200,'初始页面异常');
    equals(await response.headerValue('x-festival-release'),server.manifest.id,'发布身份');
    await page.waitForFunction(() => document.body.dataset.ready === 'true');
    await page.waitForFunction(() => document.body.dataset.live === 'online');
    return {context,page};
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function browse(page,program) {
  const first = await page.locator('[data-session]').evaluateAll(rows => rows.map(row => row.dataset.session));
  equals(first,program.rows.map(row => row.id),'首页活动');
  await page.locator('#category').selectOption('exhibit');
  await page.locator('#filter').click();
  const subset = await page.locator('[data-session]').evaluateAll(rows => rows.map(row => row.dataset.session));
  equals(subset,filterSessions(program.rows,{kind:'exhibit'}).map(row => row.id),'筛选结果');
  await page.locator('#category').selectOption('');
  await page.locator('#filter').click();
  return {total:first.length,subset};
}

async function planner(page) {
  await page.locator('[data-pick="opening"]').click();
  await page.locator('[data-pick="curator"]').click();
  await page.locator('#plan-open').click();
  await page.locator('#itinerary[data-possible="true"]').waitFor();
  const ids = await page.locator('[data-stop]').evaluateAll(rows => rows.map(row => row.dataset.stop));
  equals(ids,['opening','curator'],'添加后步行计划');
  return ids;
}

async function publish(page) {
  await page.locator('#dispatch-open').click();
  await page.locator('#dispatch-session').selectOption('curator');
  await page.locator('#dispatch-start').fill('09:15');
  await page.locator('#dispatch-end').fill('09:42');
  await page.locator('#dispatch-reason').fill('为现场交流提前开场');
  await page.locator('#dispatch-submit').click();
  await page.locator('#dispatch-result[data-published="2"]').waitFor();
}

async function details(page,manifest,phases) {
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  return stageFacts(await page.evaluate(readPageMetrics),manifest,phases);
}

export async function perform(browser,directory,spec,number) {
  const server = await startVenue(directory,spec);
  const instances = [];
  const errors = [];
  const observed = {};
  let deskFacts = null;
  let propagationMs = null;
  try {
    const guest = await open(browser,server,spec,false,errors);
    instances.push(guest);
    const program = server.board.snapshot();
    observed.browse = await browse(guest.page,program);
    const phases = [startPhase];
    if (spec.kind !== 'browse') {
      observed.plan = await planner(guest.page);
      phases.push({name:'plan',begin:'plan-begin',end:'plan-ready'});
    }
    if (spec.kind === 'change') {
      const desk = await open(browser,server,spec,true,errors);
      instances.push(desk);
      const started = performance.now();
      await publish(desk.page);
      await guest.page.locator('#program-updates[data-version="2"]').waitFor();
      await guest.page.locator('#itinerary[data-possible="false"] [data-issue="travel"]').waitFor();
      propagationMs = performance.now() - started;
      observed.updated = {
        version:await guest.page.locator('body').getAttribute('data-version'),
        issue:await guest.page.locator('[data-issue]').getAttribute('data-issue'),
        session:await guest.page.locator('[data-session="curator"] .slot-time').textContent(),
      };
      equals(observed.updated.session,'09:15–09:42 · 交流展厅','公开改期没有生效');
      deskFacts = await details(desk.page,server.manifest,[startPhase,
        {name:'dispatch',begin:'dispatch-begin',end:'dispatch-ready'}]);
    }
    const guestFacts = await details(guest.page,server.manifest,phases);
    if (errors.length) throw new Error('真实页面失败：' + errors.join('、'));
    return {
      build:server.manifest.id,mode:server.manifest.mode,browser:browser.version(),name:spec.name,number,
      observed,guestFacts,deskFacts,propagationMs,
      live:{...server.live},requests:structuredClone(server.requests),
    };
  } finally {
    try {
      for (const item of instances) await item.context.close();
    } finally {
      await server.stop();
    }
  }
}
