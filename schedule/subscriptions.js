import {randomUUID,createHash} from 'node:crypto';
import {findStage} from './program.js';
import {arrange} from './itinerary.js';
import {ScheduleError} from './board.js';
import {fold,escapeText,isoInstant} from './calendar.js';

export const SUBSCRIPTION_ID_PATTERN = /^[a-f0-9]{32}$/;
const SESSION_ID_PATTERN = /^[a-z][a-z0-9-]{0,45}$/;
export const MAX_SUBSCRIPTION_IDS = 24;
const MAX_NAME_LENGTH = 40;
const MAX_TOMBSTONES = 50;

export function subscriptionPath(id) {
  return '/api/subscriptions/' + id + '/ics';
}

function validatePayload(input,{partial=false} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ScheduleError(400,'订阅内容无效');
  }
  for (const key of Object.keys(input)) {
    if (!['name','ids','stepFree'].includes(key)) throw new ScheduleError(400,'订阅字段不受支持');
  }
  const value = {};
  if (input.name !== undefined) {
    if (typeof input.name !== 'string') throw new ScheduleError(400,'订阅名称无效');
    value.name = input.name.trim().slice(0,MAX_NAME_LENGTH);
  }
  if (input.stepFree !== undefined) value.stepFree = input.stepFree === true;
  if (input.ids !== undefined) {
    if (!Array.isArray(input.ids) || input.ids.length === 0 || input.ids.length > MAX_SUBSCRIPTION_IDS ||
        input.ids.some(id => typeof id !== 'string' || !SESSION_ID_PATTERN.test(id))) {
      throw new ScheduleError(400,'需要 1–24 个有效场次身份');
    }
    value.ids = [...new Set(input.ids)];
  }
  if (!partial && value.ids === undefined) throw new ScheduleError(400,'请选择至少一个场次');
  return value;
}

// 订阅组是服务端持有的稳定身份：地址只由组 id 决定，修改选项不会换地址。
// 日历客户端按地址轮询，因此网页关闭或刷新不影响后续更新。
export function createSubscriptionStore() {
  const records = new Map();
  return {
    create(input) {
      const value = validatePayload(input);
      const id = randomUUID().replaceAll('-','');
      const now = new Date().toISOString();
      const record = {
        id,
        name:value.name || ('订阅组 ' + id.slice(0,4)),
        ids:value.ids,
        stepFree:value.stepFree ?? false,
        rev:1,
        createdAt:now,
        updatedAt:now,
        // 用户主动移出本组的场次保留撤回墓碑，避免旧日历提醒残留。
        tombstones:[],
      };
      records.set(id,record);
      return structuredClone(record);
    },
    get(id) {
      const record = records.get(id);
      return record ? structuredClone(record) : null;
    },
    list() {
      return [...records.values()].map(record => structuredClone(record));
    },
    update(id,input) {
      const record = records.get(id);
      if (!record) throw new ScheduleError(404,'订阅不存在');
      const value = validatePayload(input,{partial:true});
      if (value.ids) {
        const removed = record.ids.filter(item => !value.ids.includes(item));
        for (const sessionId of removed) {
          const existing = record.tombstones.find(item => item.id === sessionId);
          if (existing) existing.at = new Date().toISOString();
          else record.tombstones.push({id:sessionId,at:new Date().toISOString()});
        }
        // 重新加入的场次不再保留用户移出墓碑。
        record.tombstones = record.tombstones.filter(item => value.ids.includes(item.id) === false);
        if (record.tombstones.length > MAX_TOMBSTONES) {
          record.tombstones = record.tombstones.slice(-MAX_TOMBSTONES);
        }
        record.ids = value.ids;
      }
      if (value.name !== undefined) record.name = value.name || record.name;
      if (value.stepFree !== undefined) record.stepFree = value.stepFree;
      record.rev += 1;
      record.updatedAt = new Date().toISOString();
      return structuredClone(record);
    },
    remove(id) {
      return records.delete(id);
    },
  };
}

function issueFor(failures,id) {
  return failures.find(item => item.id === id) ?? null;
}

// 核对视图：把当前赛程、本组选择与冲突/取消原因合并，供页面判断
// “赛事取消”与“用户移出订阅”两类变化。
export function describeSubscription(snapshot,record) {
  const byId = new Map(snapshot.rows.map(row => [row.id,row]));
  const view = arrange(snapshot.rows,record.ids,record.stepFree);
  const items = record.ids.map(id => {
    const row = byId.get(id);
    const issue = issueFor(view.failures,id);
    if (!row) return {id,title:id,kind:'',start:null,end:null,stage:null,stageName:'未知场馆',
      state:'missing',reason:'',issue};
    const stage = findStage(row.stage);
    return {
      id,title:row.title,kind:row.kind,start:row.start,end:row.end,stage:row.stage,
      stageName:stage ? stage.name : row.stage,state:row.state,reason:row.reason ?? '',issue,
    };
  }).sort((a,b) => (a.start ?? Number.MAX_SAFE_INTEGER) - (b.start ?? Number.MAX_SAFE_INTEGER) ||
    a.id.localeCompare(b.id));
  const removed = record.tombstones.map(tombstone => {
    const row = byId.get(tombstone.id);
    const stage = row ? findStage(row.stage) : null;
    return {
      id:tombstone.id,at:tombstone.at,
      title:row ? row.title : tombstone.id,
      start:row?.start ?? null,end:row?.end ?? null,
      stageName:stage ? stage.name : (row?.stage ?? '未知场馆'),
      eventState:row?.state ?? 'missing',
    };
  });
  return {
    schema:1,
    id:record.id,
    name:record.name,
    url:subscriptionPath(record.id),
    rev:record.rev,
    createdAt:record.createdAt,
    updatedAt:record.updatedAt,
    day:snapshot.day,
    version:snapshot.version,
    ids:[...record.ids],
    stepFree:record.stepFree,
    possible:view.possible,
    counts:{
      selected:record.ids.length,
      scheduled:items.filter(item => item.state === 'scheduled').length,
      cancelled:items.filter(item => item.state === 'cancelled').length,
      conflicts:view.failures.filter(item => ['travel','overlap','stairs'].includes(item.code)).length,
      removed:record.tombstones.length,
    },
    items,
    removed,
    failures:view.failures,
  };
}

function vevent(lines,{uid,sequence,row,status,description,properties=[]}) {
  const stage = row ? findStage(row.stage) : null;
  lines.push(
    'BEGIN:VEVENT',
    'UID:' + uid,
    'SEQUENCE:' + sequence,
    'DTSTAMP:' + isoInstant(0),
    'DTSTART:' + isoInstant(row.start),
    'DTEND:' + isoInstant(row.end),
    'SUMMARY:' + escapeText(row.title),
    'LOCATION:' + escapeText(stage ? stage.name : row.stage),
    'STATUS:' + status,
    'DESCRIPTION:' + escapeText(description),
    ...properties,
    'END:VEVENT',
  );
}

// 订阅日历与一次性导出的关键差异：
// 1) 选择中的每场都按身份输出，改期/换馆只改同一 UID 的字段并抬高 SEQUENCE；
// 2) 赛事取消输出 STATUS:CANCELLED 同 UID 条目（带缘由），不从文件里省掉；
// 3) 步行冲突只影响核对状态，订阅仍输出真实的新时间/场馆，方便用户调整；
// 4) 用户移出本组的场次输出用户撤回墓碑，客户端据此清除旧提醒。
export function renderSubscriptionFeed(snapshot,record,baseUrl='') {
  const descriptor = describeSubscription(snapshot,record);
  const byId = new Map(snapshot.rows.map(row => [row.id,row]));
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Festival Schedule//Local Subscription//ZH',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-FESTIVAL-SUBSCRIPTION:' + record.id,
    'X-FESTIVAL-GROUP:' + escapeText(record.name),
    'X-FESTIVAL-VERSION:' + snapshot.version,
    'X-FESTIVAL-REV:' + record.rev,
    'X-FESTIVAL-PLAN-POSSIBLE:' + (descriptor.possible ? 'true' : 'false'),
    'REFRESH-INTERVAL:PT5M',
    'SOURCE:' + escapeText(baseUrl + subscriptionPath(record.id)),
  ];
  for (const item of descriptor.items) {
    const row = byId.get(item.id);
    if (!row) continue;
    const uid = snapshot.day + '.' + item.id + '@festival.local';
    if (item.state === 'cancelled') {
      vevent(lines,{
        uid,sequence:snapshot.version,row,status:'CANCELLED',
        description:'本地演示赛程 · 版本 ' + snapshot.version +
          ' · 该场次已由场务取消：' + (row.reason || '未填写缘由'),
        properties:['X-FESTIVAL-STATE:cancelled','CATEGORIES:已取消'],
      });
    } else {
      const notes = ['本地演示赛程订阅「' + record.name + '」 · 赛程版本 ' + snapshot.version];
      if (row.reason) notes.push('最近变更：' + row.reason);
      if (item.issue) notes.push('当前步行核对：' + item.issue.code);
      const properties = ['X-FESTIVAL-STATE:scheduled'];
      if (item.issue) properties.push('X-FESTIVAL-PLAN-ISSUE:' + item.issue.code);
      vevent(lines,{uid,sequence:snapshot.version,row,status:'CONFIRMED',
        description:notes.join(' · '),properties});
    }
  }
  for (const tombstone of record.tombstones) {
    const row = byId.get(tombstone.id);
    if (!row) continue;
    const uid = snapshot.day + '.' + tombstone.id + '@festival.local';
    // 墓碑晚于该 UID 任何一次常规发布（常规 SEQUENCE 取赛程版本），保证序号单调。
    const sequence = snapshot.version + MAX_SUBSCRIPTION_IDS * 1000 + record.rev;
    vevent(lines,{
      uid,sequence,row,status:'CANCELLED',
      description:'你已将「' + row.title + '」移出订阅「' + record.name +
        '」，本订阅中的旧提醒随之撤回；赛事本身是否举行以赛程页面为准。移出时间 ' + tombstone.at,
      properties:['X-FESTIVAL-WITHDRAWN:user-removed','X-FESTIVAL-STATE:withdrawn'],
    });
  }
  lines.push('END:VCALENDAR');
  const ics = lines.map(fold).join('\r\n') + '\r\n';
  const etag = '"' + createHash('sha256').update(ics).digest('hex') + '"';
  return {ics,etag,descriptor};
}
