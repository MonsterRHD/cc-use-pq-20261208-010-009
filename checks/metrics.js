import {closure} from '../release/bundle.js';

export function observeTasks() {
  performance.setResourceTimingBufferSize(2400);
  window.longWork = [];
  new PerformanceObserver(event => {
    for (const entry of event.getEntries()) {
      window.longWork.push({start:entry.startTime,duration:entry.duration});
    }
  }).observe({type:'longtask',buffered:true});
}

export function readPageMetrics() {
  return {
    resources:performance.getEntriesByType('resource').map(entry => ({
      name:new URL(entry.name).pathname.slice(1),start:entry.startTime,transfer:entry.transferSize,
      encoded:entry.encodedBodySize,dec:entry.decodedBodySize,
    })),
    navigation:performance.getEntriesByType('navigation')[0].transferSize,
    marks:performance.getEntriesByType('mark').map(item => ({name:item.name,time:item.startTime})),
    longWork:window.longWork,
  };
}

function value(input,name) {
  if (!Number.isFinite(input) || input < 0) throw new Error('浏览器数据无效 ' + name);
  return input;
}

export function stageFacts(raw,manifest,phaseList) {
  const descriptions = phaseList.map(phase => {
    const end = raw.marks.find(item => item.name === phase.end)?.time;
    const begin = phase.begin ? raw.marks.find(item => item.name === phase.begin)?.time : 0;
    if (value(end,'阶段结束') < value(begin,'阶段起点')) throw new Error('阶段顺序无效');
    return {name:phase.name,begin,end,elapsed:end-begin};
  });
  for (let i = 1; i < descriptions.length; i++) {
    if (descriptions[i].begin < descriptions[i - 1].end) throw new Error('阶段重叠');
  }
  const resources = raw.resources.map(resource => {
    const asset = manifest.assets[resource.name];
    if (asset && asset.size !== resource.dec) throw new Error('浏览器资源大小不符 ' + resource.name);
    const name = descriptions.find(item => resource.start >= item.begin && resource.start <= item.end)?.name ?? 'idle';
    return {
      ...resource,stage:name,transfer:value(resource.transfer,'资源传输'),
      start:value(resource.start,'资源时点'),dec:value(resource.dec,'还原字节'),
      encoded:value(resource.encoded,'编码字节'),
    };
  });
  const navigation = value(raw.navigation,'导航');
  const work = raw.longWork.map(item => Math.max(0,value(item.duration,'每任务时长') - 50));
  return {descriptions,resources,navigation,blocking:work.reduce((sum,item) => sum + item,0),marks:raw.marks,longWork:raw.longWork};
}

export function verifyStageFacts(facts,manifest) {
  if (!facts || !Array.isArray(facts.descriptions) || !Array.isArray(facts.longWork) ||
      !Array.isArray(facts.resources) || facts.descriptions[0]?.name !== 'home') {
    throw new Error('缺少可核验的浏览证据');
  }
  const phaseNames = new Set();
  let last = 0;
  for (const phase of facts.descriptions) {
    if (phaseNames.has(phase.name) || value(phase.begin,'阶段起点') < last ||
        value(phase.end,'阶段结束') < phase.begin || phase.elapsed !== phase.end - phase.begin) {
      throw new Error('阶段顺序或耗时不一致');
    }
    phaseNames.add(phase.name);
    last = phase.end;
  }
  for (const entry of facts.resources) {
    const start = value(entry.start,'资源时点');
    const stage = facts.descriptions.find(phase => start >= phase.begin && start <= phase.end)?.name ?? 'idle';
    value(entry.transfer,'资源传输');
    value(entry.encoded,'编码字节');
    value(entry.dec,'解码字节');
    if (entry.stage !== stage ||
        (Object.hasOwn(manifest.assets,entry.name) && manifest.assets[entry.name].size !== entry.dec)) {
      throw new Error('资源归属或长度不一致');
    }
  }
  const blocking = facts.longWork.reduce((sum,entry) => {
    value(entry.start,'任务时点');
    return sum + Math.max(0,value(entry.duration,'任务时长') - 50);
  },0);
  if (blocking !== facts.blocking) throw new Error('任务阻塞合计不一致');
  value(facts.navigation,'导航传输');
  return facts;
}

export function analyzeStages(facts,manifest,names) {
  verifyStageFacts(facts,manifest);
  const loaded = new Set();
  const answer = {};
  for (const phase of facts.descriptions) {
    const resources = facts.resources.filter(item => item.stage === phase.name);
    const scripts = new Set(resources.filter(item => item.name.endsWith('.js'))
      .map(item => item.name).filter(name => !loaded.has(name)));
    const entry = names[phase.name];
    const expected = entry ? [...closure(manifest,entry)].filter(name => !loaded.has(name)) : [];
    if (scripts.size !== expected.length || expected.some(name => !scripts.has(name))) {
      throw new Error('浏览实际资源超出发布边界 ' + phase.name);
    }
    for (const name of scripts) loaded.add(name);
    answer[phase.name + 'Ms'] = phase.elapsed;
    answer[phase.name + 'Bytes'] = resources.reduce((sum,item) => sum + item.transfer,0);
  }
  if (facts.resources.some(item => item.name.endsWith('.js') && item.stage === 'idle')) {
    throw new Error('未发起功能时出现脚本加载');
  }
  answer.homeBytes += facts.navigation;
  answer.blockingMs = facts.blocking;
  return answer;
}
