import {clock,findStage,filterSessions,kinds} from '../schedule/program.js';
import {node,button,selector,labelled,json} from './dom.js';
import {createState} from './state.js';

const status = document.getElementById('live-status');
const cards = document.getElementById('sessions');
const updates = document.getElementById('program-updates');
const controls = document.getElementById('view-buttons');
const tool = document.getElementById('tool');
const category = selector('category',[['','全部'],...Object.entries(kinds)],'');
const search = node('input','',{id:'search',type:'search',placeholder:'名称或场馆'});
const form = node('form');
form.append(labelled('活动类别',category),labelled('查找',search),
  node('button','筛选',{id:'filter',type:'submit'}));
document.getElementById('filters').append(form);
let state;
let generation = 0;
let mounted;
let stream;
let synchronize;
let lastFilter = {kind:'',query:''};

function localPreference() {
  try { return sessionStorage.getItem('festival-plan'); } catch { return null; }
}

function storePreference() {
  try { sessionStorage.setItem('festival-plan',state.save()); } catch {
    // Browsing and publishing are still available when session storage is restricted.
  }
}

function summary(row) {
  return clock(row.start) + '–' + clock(row.end) + ' · ' + findStage(row.stage).name;
}

function render() {
  const current = state.get();
  const list = node('div','',{class:'session-grid'});
  const rows = filterSessions(current.rows,lastFilter);
  for (const row of rows) {
    const entry = node('article','',{'data-session':row.id,'data-state':row.state,'data-stage':row.stage});
    entry.append(node('p',kinds[row.kind],{class:'kind'}),
      node('h2',row.title),node('p',summary(row),{class:'slot-time'}));
    if (row.state === 'cancelled') entry.append(node('p','已取消 · ' + row.reason,{class:'cancelled'}));
    const selected = current.ids.includes(row.id);
    const pick = button(selected ? '移出计划' : '加入计划');
    pick.dataset.pick = row.id;
    pick.setAttribute('aria-pressed',String(selected));
    pick.disabled = row.state === 'cancelled' && !selected;
    entry.append(pick);
    list.append(entry);
  }
  if (!rows.length) list.append(node('p','没有符合条件的场次'));
  cards.replaceChildren(list);
  cards.dataset.total = rows.length;
  document.body.dataset.version = current.version;
  document.getElementById('plan-open').textContent = '我的计划（' + current.ids.length + '）';
  if (current.recent.length) {
    const recent = current.recent[0];
    updates.replaceChildren(node('strong',recent.session.title + ' · ' +
      (recent.session.state === 'cancelled' ? '已取消' : summary(recent.session))),
      node('p',recent.session.reason));
    updates.dataset.version = recent.version;
  }
}

function closeTool() {
  generation++;
  mounted?.();
  mounted = null;
  tool.hidden = true;
  tool.replaceChildren();
  delete tool.dataset.feature;
}

async function openTool(name) {
  closeTool();
  const token = generation;
  const origin = controls.querySelector('#' + name + '-open');
  tool.dataset.feature = 'loading';
  tool.hidden = false;
  tool.replaceChildren(node('p','正在加载功能',{role:'status'}));
  performance.mark(name + '-begin');
  try {
    const feature = name === 'plan' ? await import('./planner.js')
      : name === 'dispatch' ? await import('./dispatch.js')
      : await import('./subscriptions.js');
    if (token !== generation) return;
    const close = button('关闭','tool-close');
    close.addEventListener('click',() => {
      closeTool();
      origin.focus();
    });
    tool.replaceChildren(close);
    const content = node('div');
    tool.append(content);
    mounted = feature.mount(content,state);
    tool.dataset.feature = name;
    performance.mark(name + '-ready');
  } catch (error) {
    if (token !== generation) return;
    tool.dataset.feature = 'error';
    tool.replaceChildren(node('p',error.message,{role:'alert'}));
  }
}

function connect() {
  stream = new EventSource('/api/live?after=' + state.get().version);
  stream.onopen = () => {
    status.textContent = '赛程实时更新';
    document.body.dataset.live = 'online';
  };
  stream.onerror = () => {
    status.textContent = '实时更新暂不可用，正在重新连接';
    document.body.dataset.live = 'retrying';
  };
  stream.addEventListener('snapshot',event => state.replace(JSON.parse(event.data)));
  stream.addEventListener('change',event => {
    const changed = JSON.parse(event.data);
    if (state.receive(changed) === 'gap' && !synchronize) {
      synchronize = json('/api/program').then(value => state.replace(value)).catch(() => {
        stream.close();
        setTimeout(connect,350);
      }).finally(() => { synchronize = null; });
    }
  });
}

async function boot() {
  try {
    state = createState(await json('/api/program'),localPreference());
    const plan = button('我的计划','plan-open');
    plan.addEventListener('click',() => openTool('plan'));
    controls.append(plan);
    const subscriptions = button('日历订阅','subscriptions-open');
    subscriptions.addEventListener('click',() => openTool('subscriptions'));
    controls.append(subscriptions);
    if (document.body.dataset.desk === 'true') {
      const dispatch = button('发布变更','dispatch-open');
      dispatch.addEventListener('click',() => openTool('dispatch'));
      controls.append(dispatch);
    }
    form.addEventListener('submit',event => {
      event.preventDefault();
      lastFilter = {kind:category.value,query:search.value};
      render();
    });
    cards.addEventListener('click',event => {
      const id = event.target.closest('[data-pick]')?.dataset.pick;
      if (id) state.choose(id);
    });
    state.subscribe(action => {
      if (action === 'plan') storePreference();
      render();
    });
    render();
    connect();
    document.body.dataset.ready = 'true';
    performance.mark('program-ready');
  } catch (error) {
    status.textContent = error.message;
    document.body.dataset.ready = 'error';
  }
}
void boot();
