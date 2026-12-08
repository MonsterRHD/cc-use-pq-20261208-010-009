function send(response,event,id,payload) {
  const data = JSON.stringify(payload);
  return response.write('id: ' + id + '\nevent: ' + event + '\ndata: ' + data + '\n\n');
}

export function connect(request,response,board,queryAfter,events) {
  const header = request.headers['last-event-id'];
  const source = header ?? queryAfter;
  const after = /^\d+$/.test(String(source ?? '')) ? Number(source) : null;
  response.writeHead(200,{
    'Content-Type':'text/event-stream; charset=utf-8',
    'Cache-Control':'no-store',
    'X-Accel-Buffering':'no',
  });
  response.flushHeaders();
  response.write('retry: 300\n\n');
  events.connections++;
  const initial = board.updateFrom(after);
  if (initial.snapshot) {
    send(response,'snapshot',initial.snapshot.version,initial.snapshot);
    events.snapshots++;
  }
  for (const event of initial.events) {
    send(response,'change',event.version,event);
    events.replayed++;
  }
  let detach;
  const heartbeat = setInterval(() => {
    if (!response.destroyed && !response.write(': heartbeat\n\n')) response.destroy();
  },10000);
  function close() {
    clearInterval(heartbeat);
    detach?.();
    events.connections--;
  }
  response.once('close',close);
  detach = board.subscribe(event => {
    if (response.destroyed || !send(response,'change',event.version,event)) response.destroy();
    else events.changes++;
  });
}
