import http from 'node:http';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {gzipSync,brotliCompressSync} from 'node:zlib';
import {setTimeout as delay} from 'node:timers/promises';
import {readBuild} from '../release/bundle.js';
import {makeProgram} from './program.js';
import {ScheduleError} from './board.js';
import {openBoard} from './archive.js';
import {calendar} from './calendar.js';
import {connect} from './live.js';
import {renderPage} from '../site/shell.js';
import {
  createSubscriptionStore,describeSubscription,renderSubscriptionFeed,
  SUBSCRIPTION_ID_PATTERN,
} from './subscriptions.js';

function send(response,status,content,headers={}) {
  const payload = Buffer.isBuffer(content) ? content : Buffer.from(content);
  for (const [key,value] of Object.entries({'Cache-Control':'no-store','Content-Length':payload.length,...headers})) {
    response.setHeader(key,value);
  }
  response.writeHead(status);
  response.end(payload);
}

function json(response,status,data) {
  send(response,status,JSON.stringify(data),{'Content-Type':'application/json; charset=utf-8'});
}

function encoding(request) {
  const entries = String(request.headers['accept-encoding'] ?? '').split(',').map(item => item.trim().split(';'));
  const weight = name => {
    const choice = entries.find(([key]) => key === name);
    if (!choice) return 0;
    const quality = choice.slice(1).find(value => value.trim().startsWith('q='));
    return quality ? Number(quality.trim().slice(2)) : 1;
  };
  if (weight('br') > 0 && weight('br') >= weight('gzip')) return 'br';
  if (weight('gzip') > 0) return 'gzip';
  return 'identity';
}

async function readObject(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    request.resume();
    throw new ScheduleError(415,'仅接受 JSON 变更');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= 8192) chunks.push(chunk);
  }
  if (size > 8192) throw new ScheduleError(413,'变更内容太长');
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new ScheduleError(400,'读取变更失败');
  }
}

export async function startVenue(directory,options={}) {
  const manifest = await readBuild(directory);
  const board = await openBoard(makeProgram(options.extra),{historySize:options.historySize,filename:options.archive});
  const dataDelay = options.dataDelay ?? 0;
  if (!Number.isInteger(dataDelay) || dataDelay < 0 || dataDelay > 2000) throw new Error('赛程延时无效');
  const routes = new Map();
  for (const name of Object.keys(manifest.assets)) {
    const bytes = await fs.readFile(path.join(directory,name));
    routes.set('/' + name,{identity:bytes,gzip:gzipSync(bytes),br:brotliCompressSync(bytes),
      type:name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8'});
  }
  const connections = new Set();
  const requests = [];
  const live = {connections:0,snapshots:0,replayed:0,changes:0};
  const subscriptions = createSubscriptionStore();

  function subscriptionRoute(pathname) {
    const match = /^\/api\/subscriptions(?:\/([a-f0-9]{32}))?(?:\/(ics))?$/.exec(pathname);
    if (!match) return null;
    return {id:match[1] ?? null,feed:match[2] === 'ics'};
  }

  function knownSessionIds(snapshot) {
    return new Set(snapshot.rows.map(row => row.id));
  }
  const server = http.createServer(async (request,response) => {
    const entry = {path:null,method:request.method,status:null,bytes:null};
    requests.push(entry);
    response.once('finish',() => {
      entry.status = response.statusCode;
      entry.bytes = Number(response.getHeader('content-length') ?? 0);
    });
    response.once('close',() => {
      if (entry.status === null) entry.status = entry.path === '/api/live' ? 200 : 'interrupted';
    });
    try {
      const uri = new URL(request.url,'http://localhost');
      const name = entry.path = uri.pathname;
      if (request.method === 'GET') {
        if (name === '/' || name === '/desk') {
          send(response,200,renderPage(manifest.entry,manifest.id,name === '/desk'),{
            'Content-Type':'text/html; charset=utf-8','X-Festival-Release':manifest.id});
        } else if (name === '/api/program') {
          if (dataDelay) await delay(dataDelay);
          json(response,200,board.snapshot());
        } else if (name === '/api/live') {
          connect(request,response,board,uri.searchParams.get('after'),live);
        } else if (name === '/api/subscriptions' || name.startsWith('/api/subscriptions/')) {
          const route = subscriptionRoute(name);
          if (!route) throw new ScheduleError(404,'订阅地址无效');
          if (route.feed) {
            const record = subscriptions.get(route.id);
            if (!record) throw new ScheduleError(404,'订阅不存在，或本地服务已重启');
            const snapshot = board.snapshot();
            const feed = renderSubscriptionFeed(snapshot,record,'http://' + (request.headers.host ?? '127.0.0.1'));
            const tags = String(request.headers['if-none-match'] ?? '').split(',').map(value => value.trim());
            if (tags.includes(feed.etag)) {
              response.writeHead(304,{ETag:feed.etag,'Cache-Control':'no-cache','Vary':'Accept-Encoding'});
              response.end();
            } else {
              send(response,200,feed.ics,{
                'Content-Type':'text/calendar; charset=utf-8',
                'Content-Disposition':'inline; filename="festival-subscription.ics"',
                ETag:feed.etag,'Cache-Control':'no-cache',
              });
            }
          } else if (!route.id) {
            const snapshot = board.snapshot();
            json(response,200,{subscriptions:subscriptions.list().map(record => describeSubscription(snapshot,record))});
          } else {
            const record = subscriptions.get(route.id);
            if (!record) throw new ScheduleError(404,'订阅不存在，或本地服务已重启');
            json(response,200,describeSubscription(board.snapshot(),record));
          }
        } else if (name === '/favicon.ico') {
          response.writeHead(204);
          response.end();
        } else {
          const asset = routes.get(name);
          if (!asset) throw new ScheduleError(404,'资源不存在');
          const compressed = encoding(request);
          const headers = {'Content-Type':asset.type,Vary:'Accept-Encoding','Cache-Control':'public, max-age=86400, immutable'};
          if (compressed !== 'identity') headers['Content-Encoding'] = compressed;
          send(response,200,asset[compressed],headers);
        }
      } else if (name === '/api/change' && request.method === 'POST') {
        json(response,200,await board.apply(await readObject(request)));
      } else if (name === '/api/calendar' && request.method === 'POST') {
        const input = await readObject(request);
        send(response,200,calendar(board.snapshot(),input),{
          'Content-Type':'text/calendar; charset=utf-8','Content-Disposition':'attachment; filename="festival.ics"',
        });
      } else if (name === '/api/subscriptions' && request.method === 'POST') {
        const input = await readObject(request);
        const record = subscriptions.create(input);
        if (record.ids.some(id => !knownSessionIds(board.snapshot()).has(id))) {
          subscriptions.remove(record.id);
          throw new ScheduleError(400,'选择包含赛程中不存在的场次');
        }
        json(response,201,describeSubscription(board.snapshot(),record));
      } else if (name.startsWith('/api/subscriptions/') && request.method === 'PATCH') {
        const route = subscriptionRoute(name);
        if (!route || route.feed || !route.id || !SUBSCRIPTION_ID_PATTERN.test(route.id)) {
          throw new ScheduleError(404,'订阅地址无效');
        }
        const input = await readObject(request);
        if (Array.isArray(input.ids) && input.ids.some(id => !knownSessionIds(board.snapshot()).has(id))) {
          throw new ScheduleError(400,'选择包含赛程中不存在的场次');
        }
        const record = subscriptions.update(route.id,input);
        json(response,200,describeSubscription(board.snapshot(),record));
      } else if (name.startsWith('/api/subscriptions/') && request.method === 'DELETE') {
        const route = subscriptionRoute(name);
        if (!route || route.feed || !route.id) throw new ScheduleError(404,'订阅地址无效');
        subscriptions.remove(route.id);
        json(response,200,{ok:true});
      } else throw new ScheduleError(405,'请求不受支持');
    } catch (error) {
      if (response.headersSent) response.destroy();
      else json(response,error.status ?? 500,{error:error.status ? error.message : '无法完成请求'});
    }
  });
  server.on('connection',socket => {
    connections.add(socket);
    socket.once('close',() => connections.delete(socket));
  });
  await new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen(options.port ?? 0,'127.0.0.1',resolve);
  });
  return {
    url:'http://127.0.0.1:' + server.address().port,board,manifest,live,requests,subscriptions,
    async stop() {
      const complete = new Promise(resolve => server.close(resolve));
      for (const connection of connections) connection.destroy();
      await complete;
    },
  };
}
