import {clock,findStage} from '../schedule/program.js';
import {node,button,labelled} from './dom.js';
import {attachExport} from './export.js';

const descriptions = {
  cancelled:'这个场次已经取消', missing:'场次不再刊登', stairs:'场馆有台阶',
  overlap:'开始前上一场尚未结束', travel:'两场之间来不及步行',
};

export function mount(element,state) {
  const accessibility = node('input','',{id:'step-free',type:'checkbox'});
  accessibility.checked = state.get().stepFree;
  const result = node('section','',{id:'itinerary','aria-live':'polite'});
  element.replaceChildren(node('h2','我的观赛计划'),labelled('仅走无台阶路线',accessibility),result);
  function render() {
    const view = state.itinerary();
    const current = state.get();
    result.dataset.possible = String(view.possible);
    result.dataset.selected = view.selected.length;
    const ordered = node('ol');
    for (const row of view.ordered) {
      ordered.append(node('li',clock(row.start) + '–' + clock(row.end) + ' ' +
        row.title + ' · ' + findStage(row.stage).name,{'data-stop':row.id}));
    }
    const changed = node('ul');
    for (const issue of view.failures) {
      const name = current.rows.find(row => row.id === issue.id)?.title ?? issue.id;
      const entry = node('li',name + ' · ' + descriptions[issue.code],{'data-issue':issue.code});
      if (issue.required !== undefined) {
        entry.append(node('p','预留 ' + issue.gap + ' 分钟，步行需 ' + issue.required + ' 分钟'));
      }
      const remove = button('移出计划');
      remove.addEventListener('click',() => state.choose(issue.id));
      entry.append(remove);
      changed.append(entry);
    }
    const summary = !view.selected.length ? '请加入想参加的场次。' :
      view.possible ? '场次时间及步行间隔允许依次参加。' : '计划存在冲突，请调整。';
    result.replaceChildren(node('p',summary),ordered,changed);
  }
  accessibility.addEventListener('change',() => state.setStepFree(accessibility.checked));
  const stopExport = attachExport(element,state);
  const unsubscribe = state.subscribe(render);
  render();
  return () => { unsubscribe(); stopExport(); };
}
