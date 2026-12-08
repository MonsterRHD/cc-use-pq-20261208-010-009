import {clock,findStage} from '../schedule/program.js';
import {node,labelled,json} from './dom.js';

const STORE_KEY = 'festival-subscriptions-v1';
const CHOICE_ATTR = 'data-sub-choice';
const EDIT_CHOICE_ATTR = 'data-sub-edit-choice';

function loadSavedIds() {
  try {
    const value = JSON.parse(localStorage.getItem(STORE_KEY) ?? '[]');
    return Array.isArray(value) ? [...new Set(value.filter(id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)))] : [];
  } catch {
    return [];
  }
}

function persistIds(ids) {
  try { localStorage.setItem(STORE_KEY,JSON.stringify(ids)); } catch {
    // 本地存储受限时，当前页面内仍可管理订阅，地址本身由服务端持有。
  }
}

const issueText = {
  cancelled:'赛事取消',
  travel:'步行冲突',
  overlap:'时间重叠',
  stairs:'台阶不可达',
  missing:'场次缺失',
};

function choiceGrid(container,attr,selected,rows) {
  container.replaceChildren();
  for (const row of rows) {
    const label = node('label','',{class:'sub-choice'});
    const input = node('input','',{type:'checkbox',[attr]:row.id});
    input.checked = selected.has(row.id);
    const stateTag = row.state === 'cancelled' ? '（已取消）' : '';
    label.append(input,node('span',clock(row.start) + '–' + clock(row.end) + ' ' + row.title +
      ' · ' + findStage(row.stage).name + stateTag));
    container.append(label);
  }
}

export function mount(element,state) {
  element.id = 'subscription-manager';
  let savedIds = loadSavedIds();
  const lastSaved = new Map();
  let disposed = false;
  let syncToken = 0;
  let loggedVersion = 0;

  const createName = node('input','',{id:'sub-create-name',maxlength:'40',
    placeholder:'例如：周六上午可达组（可不填）'});
  const createChoices = node('div','',{id:'sub-create-choices',class:'sub-choice-grid'});
  const createStepFree = node('input','',{id:'sub-create-stepfree',type:'checkbox'});
  const createSubmit = node('button','创建订阅地址',{id:'sub-create-submit',type:'submit'});
  const createStatus = node('p','',{id:'sub-create-status',role:'status'});
  const createForm = node('form','',{id:'sub-create-form',class:'sub-create'});
  createForm.append(
    labelled('订阅组名称',createName),
    node('p','勾选这一组要订阅的场次（最多 24 场）：',{class:'sub-field-label'}),
    createChoices,
    labelled('核对步行时仅考虑无台阶路线',createStepFree),
    createSubmit,createStatus,
  );

  const overview = node('p','',{id:'sub-overview',role:'status'});
  const list = node('div','',{id:'sub-list'});
  const eventLog = node('ul','',{id:'sub-page-events','aria-label':'本页收到的赛程变更'});

  element.replaceChildren(
    node('h2','日历订阅组'),
    node('p','为一组已选场次生成地址固定的本地日历订阅：临时改期或换馆只更新同一条日历条目；' +
      '赛事取消会下发清楚的取消状态；步行冲突时订阅仍给出真实变更。多组订阅各自独立，' +
      '修改一组的选项不会影响另一组。',{class:'sub-intro'}),
    createForm,
    node('h3','我的订阅（地址已交给日历客户端后，关闭本页也会继续更新）'),
    overview,list,
    node('h3','本页收到的变更'),eventLog,
  );

  function currentRows() {
    return state.get().rows;
  }

  function renderCreateChoices() {
    const selected = new Set([...createChoices.querySelectorAll('input[' + CHOICE_ATTR + ']:checked')]
      .map(input => input.getAttribute(CHOICE_ATTR)));
    choiceGrid(createChoices,CHOICE_ATTR,selected,currentRows());
  }

  function appendEvent(event) {
    const when = new Date().toLocaleTimeString('zh-CN',{hour12:false});
    const detail = event.session.state === 'cancelled'
      ? '已取消 · ' + event.session.reason
      : clock(event.session.start) + '–' + clock(event.session.end) + ' · ' + findStage(event.session.stage).name;
    const item = node('li','[' + when + '] 赛程版本 v' + event.version + ' · ' +
      event.session.title + ' · ' + detail,{'data-sub-event-version':String(event.version)});
    eventLog.prepend(item);
    while (eventLog.children.length > 20) eventLog.lastElementChild.remove();
  }

  function renderItem(item) {
    const li = node('li','',{'data-sub-item':item.id,'data-state':item.state});
    if (item.issue?.code) li.setAttribute('data-issue',item.issue.code);
    const badgeClass = item.state === 'cancelled' ? 'cancelled'
      : item.issue ? 'conflict' : 'ok';
    const badgeText = item.state === 'cancelled' ? issueText.cancelled
      : item.issue ? (issueText[item.issue.code] ?? '需调整') : '正常';
    li.append(node('span',badgeText,{class:'sub-badge sub-badge-' + badgeClass}));
    li.append(node('span',item.title + ' · ' +
      (item.start === null ? '' : clock(item.start) + '–' + clock(item.end) + ' · ') + item.stageName));
    if (item.state === 'cancelled') {
      li.append(node('p','赛事取消缘由：' + (item.reason || '场务未填写'),{class:'sub-detail sub-cancel-reason'}));
    } else if (item.issue?.required !== undefined) {
      li.append(node('p','当前预留 ' + item.issue.gap + ' 分钟，两场之间步行需要 ' +
        item.issue.required + ' 分钟；订阅已按新时间更新，可据此调整。',{class:'sub-detail'}));
    } else if (item.issue?.code === 'stairs') {
      li.append(node('p','该场馆有台阶，与“仅无台阶路线”的选项冲突。',{class:'sub-detail'}));
    }
    return li;
  }

  function renderRemoved(desc) {
    const wrap = node('div','',{'data-sub-removed-wrap':''});
    if (!desc.removed.length) {
      wrap.append(node('p','没有你手动移出的场次。',{class:'sub-muted'}));
      return wrap;
    }
    wrap.append(node('h4','你已移出本订阅（这是你的选择，不是赛事取消）'));
    const ul = node('ul','',{'data-sub-removed-list':''});
    for (const tombstone of desc.removed) {
      const li = node('li','',{'data-sub-removed':tombstone.id});
      const when = new Date(tombstone.at).toLocaleString('zh-CN',{hour12:false});
      li.append(node('span',tombstone.title + ' · ' +
        (tombstone.start === null ? '' : clock(tombstone.start) + '–' + clock(tombstone.end) + ' · ') +
        tombstone.stageName + ' · 移出时间 ' + when));
      const readd = node('button','重新加入本组',{type:'button','data-sub-readd':tombstone.id});
      readd.addEventListener('click',() => patchSubscription(desc.id,
        {ids:[...desc.ids,tombstone.id],stepFree:desc.stepFree},readd));
      li.append(readd);
      ul.append(li);
    }
    wrap.append(ul);
    return wrap;
  }

  function renderCard(desc) {
    if (desc.missing) {
      const card = node('section','',{class:'sub-card sub-card-missing','data-sub-card':desc.id});
      card.append(node('h3','订阅 ' + desc.id.slice(0,8)));
      card.append(node('p','本地服务中找不到这组订阅（服务进程可能已重启）。日历客户端里的旧地址需要重新创建。',
        {role:'alert'}));
      const forget = node('button','从本机列表移除',{type:'button'});
      forget.addEventListener('click',() => {
        savedIds = savedIds.filter(id => id !== desc.id);
        persistIds(savedIds);
        refresh();
      });
      card.append(forget);
      return card;
    }
    const absoluteUrl = new URL(desc.url,location.origin).href;
    const card = node('section','',{
      class:'sub-card','data-sub-card':desc.id,'data-sub-rev':String(desc.rev),
      'data-sub-version':String(desc.version),'data-sub-possible':String(desc.possible),
    });
    card.append(node('h3',desc.name,{'data-sub-name':''}));
    const urlRow = node('div','',{class:'sub-url-row'});
    const urlInput = node('input','',{'data-sub-url':'',readonly:'readonly',value:absoluteUrl});
    urlInput.setAttribute('aria-label','订阅地址');
    const copy = node('button','复制订阅地址',{type:'button','data-sub-copy':''});
    copy.addEventListener('click',async () => {
      try {
        await navigator.clipboard.writeText(absoluteUrl);
        copy.textContent = '已复制';
      } catch {
        urlInput.select();
        document.execCommand('copy');
        copy.textContent = '已选中地址';
      }
      setTimeout(() => { copy.textContent = '复制订阅地址'; },1600);
    });
    const open = node('a','在浏览器打开',{href:absoluteUrl,target:'_blank',rel:'noopener','data-sub-open':''});
    urlRow.append(urlInput,copy,open);
    card.append(urlRow);

    const sync = node('p','',{'data-sub-sync':'',role:'status'});
    sync.dataset.version = String(desc.version);
    sync.textContent = '已核对赛程 v' + desc.version + '：' + desc.counts.selected + ' 场选择 · ' +
      desc.counts.scheduled + ' 场正常 · ' + desc.counts.cancelled + ' 场赛事取消 · ' +
      desc.counts.conflicts + ' 处步行冲突 · ' + desc.counts.removed + ' 场已移出' +
      (desc.possible ? '；当前计划可行。' : '；当前计划需调整（订阅仍保留真实变更）。');
    const check = node('button','立即核对最新状态',{type:'button','data-sub-check':''});
    check.addEventListener('click',async () => {
      check.disabled = true;
      sync.textContent = '正在向本地服务核对…';
      try { await refresh(); } finally { /* 卡片由 refresh 重建 */ }
    });
    card.append(sync,check);

    const items = node('ul','',{'data-sub-items':''});
    for (const item of desc.items) items.append(renderItem(item));
    card.append(node('h4','本组场次（跟随场次身份更新）'),items);
    card.append(renderRemoved(desc));

    const editor = node('fieldset','',{class:'sub-editor'});
    editor.append(node('legend','修改这组的选项（保存后地址保持不变）'));
    const editChoices = node('div','',{class:'sub-choice-grid','data-sub-edit-choices':''});
    choiceGrid(editChoices,EDIT_CHOICE_ATTR,new Set(desc.ids),currentRows());
    const editStepFree = node('input','',{type:'checkbox','data-sub-edit-stepfree':''});
    editStepFree.checked = desc.stepFree;
    const save = node('button','保存修改',{type:'button','data-sub-save':''});
    const editStatus = node('p','',{'data-sub-edit-status':'',role:'status'});
    const saved = lastSaved.get(desc.id);
    if (saved) {
      editStatus.textContent = saved.message;
      editStatus.dataset.saved = 'true';
      editStatus.dataset.rev = String(saved.rev);
    }
    save.addEventListener('click',() => {
      const ids = [...editChoices.querySelectorAll('input[' + EDIT_CHOICE_ATTR + ']:checked')]
        .map(input => input.getAttribute(EDIT_CHOICE_ATTR));
      if (!ids.length) {
        editStatus.textContent = '至少保留一个场次；不再需要整组时可移除本机订阅记录。';
        editStatus.dataset.saved = 'false';
        return;
      }
      save.disabled = true;
      editStatus.textContent = '正在保存…';
      editStatus.dataset.saved = 'pending';
      patchSubscription(desc.id,{ids,stepFree:editStepFree.checked},save,editStatus);
    });
    editor.append(editChoices,labelled('仅走无台阶路线',editStepFree),save,editStatus);
    card.append(editor);
    return card;
  }

  async function patchSubscription(id,body,trigger,statusEl) {
    try {
      const updated = await json('/api/subscriptions/' + id,{
        method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
      });
      if (disposed) return;
      lastSaved.set(id,{rev:updated.rev,message:'已保存；地址不变，订阅状态已按赛程 v' + updated.version + ' 核对。'});
      await refresh();
    } catch (error) {
      if (disposed) return;
      statusEl.textContent = error.message + '；本次修改未保存。';
      statusEl.dataset.saved = 'false';
      trigger.disabled = false;
    }
  }

  async function refresh() {
    const token = ++syncToken;
    const descriptors = [];
    for (const id of savedIds) {
      try {
        descriptors.push(await json('/api/subscriptions/' + id));
      } catch {
        descriptors.push({id,missing:true});
      }
    }
    if (disposed || token !== syncToken) return;
    list.replaceChildren(...descriptors.map(renderCard));
    overview.textContent = savedIds.length
      ? '本机保留 ' + savedIds.length + ' 组订阅地址；状态随赛程推送自动核对。'
      : '还没有订阅组：在上方勾选场次并创建。';
  }

  createForm.addEventListener('submit',async event => {
    event.preventDefault();
    const ids = [...createChoices.querySelectorAll('input[' + CHOICE_ATTR + ']:checked')]
      .map(input => input.getAttribute(CHOICE_ATTR));
    if (!ids.length) {
      createStatus.textContent = '请至少勾选一个场次。';
      return;
    }
    createSubmit.disabled = true;
    createStatus.textContent = '正在创建订阅…';
    try {
      const desc = await json('/api/subscriptions',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({name:createName.value.trim(),ids,stepFree:createStepFree.checked}),
      });
      if (disposed) return;
      if (!savedIds.includes(desc.id)) {
        savedIds.push(desc.id);
        persistIds(savedIds);
      }
      lastSaved.set(desc.id,{rev:desc.rev,message:'订阅已创建，地址固定，可交给日历客户端。'});
      createName.value = '';
      createStatus.textContent = '已创建「' + desc.name + '」，订阅地址见下方卡片。';
      createStatus.dataset.createdId = desc.id;
      renderCreateChoices();
      await refresh();
    } catch (error) {
      if (!disposed) createStatus.textContent = error.message;
    } finally {
      createSubmit.disabled = false;
    }
  });

  const unsubscribe = state.subscribe(action => {
    if (action !== 'schedule') return;
    const current = state.get();
    const latest = current.recent[0];
    if (latest && latest.version !== loggedVersion) {
      loggedVersion = latest.version;
      appendEvent(latest);
    }
    renderCreateChoices();
    refresh();
  });

  renderCreateChoices();
  refresh();
  return () => { disposed = true; unsubscribe(); };
}
