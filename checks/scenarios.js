function limit(value,min,max,name,integer=true) {
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error('无效工况 ' + name);
  }
  return value;
}

export function normalize(value) {
  if (!value || !/^[a-z][a-z0-9-]{0,39}$/.test(value.name) ||
      !['browse','plan','change'].includes(value.kind)) throw new Error('工况模式无效');
  return {
    name:value.name,kind:value.kind,
    width:limit(value.width ?? 1024,320,1920,'width'),
    height:limit(value.height ?? 768,400,1440,'height'),
    latency:limit(value.latency ?? 15,0,1000,'latency'),
    kbps:limit(value.kbps ?? 18000,128,100000,'kbps'),
    cpu:limit(value.cpu ?? 1,1,8,'cpu',false),
    extra:limit(value.extra ?? 0,0,100,'extra'),
    dataDelay:limit(value.dataDelay ?? 0,0,2000,'dataDelay'),
    samples:limit(value.samples ?? 1,1,5,'samples'),
  };
}

export function normalizeSet(list) {
  if (!Array.isArray(list) || !list.length || list.length > 12) throw new Error('工况范围无效');
  const values = list.map(normalize);
  if (values.length !== new Set(values.map(value => value.name)).size) throw new Error('工况重复');
  return values;
}

export const defaults = [
  {name:'show-only',kind:'browse',width:390,height:844,latency:80,kbps:1800,cpu:3,extra:24},
  {name:'personal-plan',kind:'plan',width:800,height:720},
  {name:'live-announcement',kind:'change',width:540,height:800,latency:35,kbps:6000,cpu:2},
];
