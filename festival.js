import {parseArgs} from 'node:util';
import {readFile} from 'node:fs/promises';
import {build,buildImpact} from './release/bundle.js';
import {startVenue} from './schedule/http.js';
import {examine} from './checks/examine.js';
import {defaults} from './checks/scenarios.js';
import {headline,validateReport} from './checks/report.js';
import {runSubscriptionVerification} from './checks/subscriptionVerify.js';

const {positionals,values} = parseArgs({allowPositionals:true,options:{
  mode:{type:'string'},output:{type:'string'},directory:{type:'string'},config:{type:'string'},
  port:{type:'string'},report:{type:'string'},
}});

async function main() {
  if (positionals.length !== 1) throw new Error('请指定 build、serve、accept 或 report');
  const [command] = positionals;
  const input = values.config ? JSON.parse(await readFile(values.config,'utf8')) : {};
  if (command === 'build') {
    const mode = values.mode ?? 'split';
    console.log(JSON.stringify(buildImpact(await build(values.output ?? 'dist/' + mode,mode)),null,2));
  } else if (command === 'serve') {
    const app = await startVenue(values.directory ?? 'dist/split',{
      ...input,port:Number(values.port ?? process.env.PORT ?? 0),
    });
    console.log(app.url);
    process.once('SIGINT',() => app.stop());
    process.once('SIGTERM',() => app.stop());
  } else if (command === 'accept') {
    const result = await examine({scenarios:input.scenarios ?? defaults,output:values.output ?? 'reports',
      limits:input.limits,modes:values.mode ? [values.mode] : undefined});
    console.log(headline(result.report));
    console.log(result.directory);
    if (!result.report.pass) process.exitCode = 2;
  } else if (command === 'report') {
    const report = JSON.parse(await readFile(values.report,'utf8'));
    validateReport(report);
    console.log(headline(report));
    if (!report.pass) process.exitCode = 2;
  } else if (command === 'subscriptions') {
    const result = await runSubscriptionVerification({output:values.output ?? 'reports'});
    console.log('订阅两组核验：' + (result.record.pass ? '全部断言通过' : '存在失败'));
    console.log('记录目录：' + result.directory);
    console.log('刷新 ' + result.record.calendar.summary.refreshes +
      ' 次（全量 ' + result.record.calendar.summary.fullFetches +
      ' / 304 ' + result.record.calendar.summary.notModified +
      '），日历体传输合计 ' + result.record.calendar.summary.totalBodyBytes + ' 字节');
    if (!result.record.pass) process.exitCode = 2;
  } else throw new Error('未知命令 ' + command);
}

main().catch(error => {
  console.error(error.stack ?? error.message);
  process.exitCode = 1;
});
