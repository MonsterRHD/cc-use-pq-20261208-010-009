import {findStage,orderSessions} from './program.js';

const distances = Object.freeze({
  'court:gallery': 12, 'court:hall': 8, 'court:loft': 13,
  'gallery:hall': 14, 'gallery:loft': 9, 'hall:loft': 7,
});

export function walkingMinutes(from,to,stepFree=false) {
  if (!findStage(from) || !findStage(to)) throw new Error('步行场馆未知');
  if (stepFree && (!findStage(from).stepFree || !findStage(to).stepFree)) return null;
  if (from === to) return 0;
  const key = [from,to].sort().join(':');
  return distances[key] + (stepFree ? 4 : 0);
}

export function arrange(rows,selected,stepFree=false) {
  if (!Array.isArray(selected) || selected.some(id => typeof id !== 'string') || selected.length > 24) {
    throw new Error('选择场次无效');
  }
  const byId = new Map(rows.map(row => [row.id,row]));
  const chosen = [];
  const failures = [];
  for (const id of new Set(selected)) {
    const row = byId.get(id);
    if (!row || row.state === 'cancelled') failures.push({id,code:row ? 'cancelled' : 'missing'});
    else if (stepFree && !findStage(row.stage).stepFree) failures.push({id,code:'stairs'});
    else chosen.push(row);
  }
  const ordered = orderSessions(chosen);
  for (let i = 1; i < ordered.length; i++) {
    const before = ordered[i - 1];
    const after = ordered[i];
    const travel = walkingMinutes(before.stage,after.stage,stepFree);
    const gap = after.start - before.end;
    if (gap < travel) {
      failures.push({id:after.id,previous:before.id,code:gap < 0 ? 'overlap' : 'travel',
        gap,required:travel});
    }
  }
  return {
    selected:[...new Set(selected)],
    stepFree:Boolean(stepFree),
    ordered,
    failures,
    possible:failures.length === 0,
  };
}

export function restorePlan(raw) {
  if (!raw) return {ids:[],stepFree:false};
  try {
    const {ids,stepFree} = JSON.parse(raw);
    if (Array.isArray(ids) && ids.length <= 24 &&
      ids.every(value => typeof value === 'string' && value.length <= 46)) {
      return {ids:[...new Set(ids)],stepFree:stepFree === true};
    }
  } catch {
    // An unreadable local preference does not prevent opening the programme.
  }
  return {ids:[],stepFree:false};
}
