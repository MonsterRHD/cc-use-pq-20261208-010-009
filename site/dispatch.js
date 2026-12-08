import {stages,clock,parseClock} from '../schedule/program.js';
import {node,selector,labelled,post} from './dom.js';

export function mount(element,state) {
  const starting = state.get();
  const selected = selector('dispatch-session',starting.rows.map(row => [row.id,row.title]),starting.rows[0].id);
  const stage = selector('dispatch-stage',stages.map(room => [room.id,room.name]),'hall');
  const start = node('input','',{id:'dispatch-start',type:'time',required:'required'});
  const end = node('input','',{id:'dispatch-end',type:'time',required:'required'});
  const condition = selector('dispatch-state',[['scheduled','正常'],['cancelled','取消']],'scheduled');
  const reason = node('input','',{id:'dispatch-reason',maxlength:140,required:'required'});
  const status = node('p','',{id:'dispatch-result',role:'status'});
  const form = node('form');
  const submit = node('button','确认发布',{id:'dispatch-submit',type:'submit'});
  form.append(labelled('活动',selected),labelled('场馆',stage),labelled('开始',start),labelled('结束',end),
    labelled('对外状态',condition),labelled('变更原因',reason),submit);
  element.replaceChildren(node('h2','场务发布'),form,status);
  let version;
  let disposed = false;
  function reset() {
    const active = state.get();
    const row = active.rows.find(item => item.id === selected.value);
    version = active.version;
    stage.value = row.stage;
    start.value = clock(row.start);
    end.value = clock(row.end);
    condition.value = row.state;
  }
  selected.addEventListener('change',reset);
  form.addEventListener('submit',async event => {
    event.preventDefault();
    submit.disabled = true;
    status.textContent = '正在校验场次';
    try {
      const result = await post('/api/change',{version,id:selected.value,stage:stage.value,start:parseClock(start.value),
        end:parseClock(end.value),state:condition.value,reason:reason.value});
      if (disposed) return;
      state.receive(result);
      version = result.version;
      status.dataset.published = result.version;
      status.textContent = '已发布版本 ' + result.version;
      reason.value = '';
    } catch (error) {
      if (!disposed) status.textContent = error.message + '。可重新选择场次更新版本。';
    } finally {
      submit.disabled = false;
    }
  });
  reset();
  return () => { disposed = true; };
}
