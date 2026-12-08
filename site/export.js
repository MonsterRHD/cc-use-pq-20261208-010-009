import {button,node} from './dom.js';

function downloadFile(blob,filename) {
  const url = URL.createObjectURL(blob);
  const anchor = node('a','',{href:url,download:filename});
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url),1000);
}

export function attachExport(parent,state) {
  const control = button('导出到日历','calendar-export');
  const status = node('p','',{id:'calendar-status',role:'status'});
  parent.append(control,status);
  let pending = false;
  let disposed = false;
  function render() {
    const view = state.itinerary();
    control.disabled = pending || !view.selected.length || !view.possible;
  }
  control.addEventListener('click',async () => {
    const selection = state.get();
    pending = true;
    render();
    status.textContent = '正在校验当前计划。';
    try {
      const response = await fetch('/api/calendar',{method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({version:selection.version,ids:selection.ids,stepFree:selection.stepFree})});
      if (!response.ok) throw new Error((await response.json()).error);
      const evidence = await response.blob();
      const latest = state.get();
      if (latest.version !== selection.version || latest.stepFree !== selection.stepFree ||
          latest.ids.join(',') !== selection.ids.join(',')) throw new Error('计划已变化，请重新导出。');
      if (disposed) return;
      downloadFile(evidence,'festival-' + selection.day + '.ics');
      status.textContent = '已导出当前赛程计划。';
    } catch (error) {
      if (!disposed) status.textContent = error.message;
    } finally {
      pending = false;
      if (!disposed) render();
    }
  });
  const unsubscribe = state.subscribe(render);
  render();
  return () => {
    disposed = true;
    unsubscribe();
  };
}
