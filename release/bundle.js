import {rollup} from 'rollup';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {promises as fs} from 'node:fs';
import {createHash} from 'node:crypto';
import {gzipSync,brotliCompressSync} from 'node:zlib';

const root = fileURLToPath(new URL('../',import.meta.url));
export function sha(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function keyFor({mode,entry,features,assets}) {
  return sha(JSON.stringify({mode,entry,features,assets}));
}

export function closure(manifest,entry) {
  const names = new Set();
  const remaining = [entry];
  while (remaining.length) {
    const name = remaining.pop();
    if (names.has(name)) continue;
    if (!Object.hasOwn(manifest.assets,name)) throw new Error('发布依赖不存在');
    names.add(name);
    remaining.push(...manifest.assets[name].imports);
  }
  return names;
}

export function checkBuild(record) {
  if (!record || record.schema !== 1 || !['full','split'].includes(record.mode) ||
      !record.features || !record.assets ||
      ![record.entry,record.features.plan,record.features.dispatch,'festival.css']
        .every(name => Object.hasOwn(record.assets,name))) {
    throw new Error('发布清单无效');
  }
  for (const [name,asset] of Object.entries(record.assets)) {
    if (!/^(festival\.css|chunks\/[a-z0-9_-]+-[a-f0-9]+\.js)$/.test(name) ||
        !/^[a-f0-9]{64}$/.test(asset.sha) ||
        ['size','gzip','brotli'].some(field => !Number.isSafeInteger(asset[field]) || asset[field] < 0) ||
        ['imports','dynamic','modules'].some(field => !Array.isArray(asset[field])) ||
        [...asset.imports,...asset.dynamic].some(target => !Object.hasOwn(record.assets,target))) {
      throw new Error('资源清单不一致 ' + name);
    }
  }
  if (record.id !== keyFor(record)) throw new Error('发布身份不一致');
  closure(record,record.entry);
  return record;
}

async function fileRecord(folder,name,imports=[],dynamic=[],modules=[]) {
  const data = await fs.readFile(path.join(folder,name));
  return {size:data.length,gzip:gzipSync(data).length,brotli:brotliCompressSync(data).length,
    sha:sha(data),imports,dynamic,modules};
}

export async function build(folder,mode='split') {
  if (!['full','split'].includes(mode)) throw new Error('发布类型无效');
  folder = path.resolve(folder);
  await fs.mkdir(path.dirname(folder),{recursive:true});
  const stage = await fs.mkdtemp(path.join(path.dirname(folder),'.festival-'));
  try {
    const bundle = await rollup({input:path.join(root,'site/dashboard.js')});
    let output;
    try {
      ({output} = await bundle.write({dir:stage,format:'esm',inlineDynamicImports:mode === 'full',
        entryFileNames:'chunks/[name]-[hash].js',chunkFileNames:'chunks/[name]-[hash].js',compact:true}));
    } finally {
      await bundle.close();
    }
    const assets = {};
    const features = {};
    let entry;
    for (const chunk of output.sort((a,b) => a.fileName.localeCompare(b.fileName))) {
      if (chunk.type !== 'chunk') throw new Error('未知发布格式');
      const modules = Object.keys(chunk.modules).map(file => path.relative(root,file).split(path.sep).join('/')).sort();
      const name = chunk.fileName;
      if (chunk.isEntry) entry = name;
      if (modules.includes('site/planner.js')) features.plan = name;
      if (modules.includes('site/dispatch.js')) features.dispatch = name;
      if (modules.includes('site/subscriptions.js')) features.subscriptions = name;
      assets[name] = await fileRecord(stage,name,chunk.imports,chunk.dynamicImports,modules);
    }
    await fs.copyFile(path.join(root,'site/festival.css'),path.join(stage,'festival.css'));
    assets['festival.css'] = await fileRecord(stage,'festival.css');
    const manifest = {schema:1,mode,entry,features,assets};
    manifest.id = keyFor(manifest);
    checkBuild(manifest);
    await fs.writeFile(path.join(stage,'manifest.json'),JSON.stringify(manifest,null,2) + '\n');
    try {
      await fs.rename(stage,folder);
    } catch (error) {
      if (!['EEXIST','ENOTEMPTY'].includes(error.code)) throw error;
      if ((await readBuild(folder)).id !== manifest.id) throw new Error('原目录包含另一个发布物');
    }
    return manifest;
  } finally {
    await fs.rm(stage,{recursive:true,force:true});
  }
}

export async function readBuild(directory) {
  const manifest = checkBuild(JSON.parse(await fs.readFile(path.join(directory,'manifest.json'),'utf8')));
  for (const [name,expected] of Object.entries(manifest.assets)) {
    const actual = await fileRecord(directory,name);
    if (['sha','size','gzip','brotli'].some(field => actual[field] !== expected[field])) {
      throw new Error('构建内容不匹配 ' + name);
    }
  }
  return manifest;
}

export function buildImpact(manifest) {
  const initial = closure(manifest,manifest.entry);
  const gzip = names => [...names].reduce((sum,name) => sum + manifest.assets[name].gzip,0);
  const feature = name => [...closure(manifest,manifest.features[name])].filter(file => !initial.has(file));
  return {
    id:manifest.id,mode:manifest.mode,
    initialGzip:gzip(initial),
    planGzip:gzip(feature('plan')),
    dispatchGzip:gzip(feature('dispatch')),
    allGzip:gzip(Object.keys(manifest.assets).filter(name => name.endsWith('.js'))),
  };
}
