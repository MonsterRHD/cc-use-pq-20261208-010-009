import {isDeepStrictEqual} from 'node:util';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {buildImpact,checkBuild} from '../release/bundle.js';
import {analyzeStages} from './metrics.js';
import {normalizeSet} from './scenarios.js';

export const releaseLimits = Object.freeze({
  initialGzip:14000,allGzip:32000,homeMs:5000,homeBytes:120000,
  planMs:2500,dispatchMs:2500,propagationMs:7000,blockingMs:500,
});

function budgets(input) {
  const values = {...releaseLimits,...input};
  for (const [metric,value] of Object.entries(values)) {
    if (!Object.hasOwn(releaseLimits,metric) || !Number.isFinite(value) || value < 0) throw new Error('资源预算无效 ' + metric);
  }
  return values;
}

export function percentile(samples,quantile) {
  if (!samples.length || samples.some(value => !Number.isFinite(value) || value < 0) ||
      !Number.isFinite(quantile) || quantile <= 0 || quantile > 1) throw new Error('样本分位无效');
  return [...samples].sort((a,b) => a-b)[Math.ceil(quantile * samples.length)-1];
}

function factMetrics(sample,manifest,kind) {
  const resources = sample.requests.filter(row => row.path !== '/api/live');
  if (resources.some(row => ![200,204].includes(row.status))) throw new Error('浏览器请求遗漏或失败');
  const visitor = analyzeStages(sample.guestFacts,manifest,{
    home:manifest.entry,plan:manifest.features.plan,
  });
  const phaseNames = sample.guestFacts.descriptions.map(row => row.name);
  if (!isDeepStrictEqual(phaseNames,kind === 'browse' ? ['home'] : ['home','plan'])) {
    throw new Error('观众步骤不符');
  }
  if (kind === 'change') {
    if (!sample.deskFacts || sample.live.changes !== 2 || sample.observed.updated?.issue !== 'travel' ||
        !resources.some(row => row.path === '/api/change' && row.method === 'POST')) {
      throw new Error('未发生真实的场务到观众更新');
    }
    const desk = analyzeStages(sample.deskFacts,manifest,{home:manifest.entry,dispatch:manifest.features.dispatch});
    return {...visitor,dispatchMs:desk.dispatchMs,dispatchBytes:desk.dispatchBytes,
      blockingMs:visitor.blockingMs + desk.blockingMs,propagationMs:sample.propagationMs};
  }
  if (sample.deskFacts || sample.live.changes || sample.propagationMs !== null) throw new Error('工况含意外变更');
  return visitor;
}

export function judge(manifest,input,samples,overrides) {
  const limits = budgets(overrides);
  const footprint = buildImpact(manifest);
  const assetChecks = ['initialGzip','allGzip'].map(name => ({name,value:footprint[name],limit:limits[name],pass:footprint[name] <= limits[name]}));
  if (samples.some(sample => sample.build !== manifest.id || sample.mode !== manifest.mode ||
      !input.some(spec => spec.name === sample.name))) throw new Error('样本构建不匹配');
  const cases = input.map(spec => {
    const population = samples.filter(sample => sample.name === spec.name);
    const ids = new Set(population.map(sample => sample.number));
    const versions = new Set(population.map(sample => sample.browser));
    if (ids.size !== spec.samples || ids.size !== population.length ||
        [...ids].some(id => !Number.isInteger(id) || id < 1 || id > spec.samples) || versions.size !== 1) {
      throw new Error('样本重复、不完整或浏览器混用');
    }
    const observations = population.map(sample => factMetrics(sample,manifest,spec.kind));
    const metrics = Object.fromEntries(Object.keys(observations[0]).map(name => {
      const all = observations.map(item => item[name]);
      return [name,{count:all.length,p50:percentile(all,.5),p90:percentile(all,.9),max:Math.max(...all)}];
    }));
    const checks = Object.keys(metrics).filter(name => Object.hasOwn(limits,name)).map(name => ({
      name,value:metrics[name].p90,limit:limits[name],pass:metrics[name].p90 <= limits[name],
    }));
    return {spec,browser:[...versions][0],metrics,checks,pass:checks.every(check => check.pass)};
  });
  return {footprint,limits,assetChecks,cases,pass:assetChecks.every(check => check.pass) && cases.every(item => item.pass)};
}

export function paired(left,right,baseline,candidate) {
  if (left.cases.length !== right.cases.length || baseline.length !== candidate.length) throw new Error('工况数不一致');
  const cases = left.cases.map((item,index) => {
    const other = right.cases[index];
    if (item.browser !== other.browser || !isDeepStrictEqual(item.spec,other.spec)) throw new Error('工况或浏览器不一致');
    for (const sample of baseline.filter(sample => sample.name === item.spec.name)) {
      const match = candidate.find(other => other.name === sample.name && other.number === sample.number);
      if (!match || !isDeepStrictEqual(sample.observed,match.observed)) throw new Error('构建结果的业务行为发生变化');
    }
    return {name:item.spec.name,diff:Object.fromEntries(Object.entries(item.metrics).map(([key,value]) =>
      [key,other.metrics[key].p90 - value.p90]))};
  });
  return {cases,homeGzipDelta:right.footprint.initialGzip - left.footprint.initialGzip,
    totalGzipDelta:right.footprint.allGzip - left.footprint.allGzip};
}

export function validateReport(report) {
  if (report.schema !== 1 || !Array.isArray(report.results) || !Array.isArray(report.evidence) ||
      !report.results.length || report.results.length > 2 || report.results.length !== report.evidence.length) {
    throw new Error('报告结构无效');
  }
  const results = report.evidence.map(({manifest,samples},i) => {
    const result = report.results[i];
    const copy = judge(checkBuild(manifest),normalizeSet(result.cases.map(item => item.spec)),samples,result.limits);
    if (!isDeepStrictEqual(copy,result)) throw new Error('报告统计与采样不一致');
    return copy;
  });
  const relation = results.length === 2 ? paired(results[0],results[1],report.evidence[0].samples,report.evidence[1].samples) : null;
  if (!isDeepStrictEqual(relation,report.comparison) || report.pass !== results.every(result => result.pass)) {
    throw new Error('报告总体结论不一致');
  }
  return results;
}

function renderLine(check) {
  return '  ' + (check.pass ? 'PASS ' : 'FAIL ') + check.name + ' ' + check.value.toFixed(2) + ' / ' + check.limit;
}

export function headline(report) {
  const lines = ['赛程台发布结果',report.pass ? '预算通过' : '预算超限'];
  for (const result of report.results) {
    lines.push('',result.footprint.mode + ' ' + result.footprint.id);
    lines.push(...result.assetChecks.map(renderLine));
    for (const item of result.cases) {
      lines.push(item.spec.name + ' Chromium ' + item.browser,...item.checks.map(renderLine));
    }
  }
  if (report.comparison) {
    lines.push('','候选首屏 gzip 差值 ' + report.comparison.homeGzipDelta + ' 字节');
    for (const item of report.comparison.cases) {
      lines.push(item.name,...Object.entries(item.diff).map(([name,value]) => '  ' + name + ' ' + value.toFixed(2)));
    }
  }
  return lines.join('\n') + '\n';
}

export async function persist(folder,report) {
  validateReport(report);
  await fs.mkdir(folder,{recursive:true});
  const temp = await fs.mkdtemp(path.join(folder,'.festival-report-'));
  const out = path.join(folder,randomUUID());
  try {
    await fs.writeFile(path.join(temp,'report.json'),JSON.stringify(report,null,2) + '\n');
    await fs.writeFile(path.join(temp,'summary.txt'),headline(report));
    await fs.rename(temp,out);
    return out;
  } finally {
    await fs.rm(temp,{recursive:true,force:true});
  }
}
