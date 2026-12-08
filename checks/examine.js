import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {build} from '../release/bundle.js';
import {normalizeSet} from './scenarios.js';
import {startChromium,perform} from './browser.js';
import {judge,paired,persist} from './report.js';

export async function examine({scenarios,output,limits,modes=['full','split']}) {
  const input = normalizeSet(scenarios);
  if (!Array.isArray(modes) || !modes.length || new Set(modes).size !== modes.length ||
      modes.some(mode => !['full','split'].includes(mode))) throw new Error('构建组合无效');
  const home = await mkdtemp(path.join(os.tmpdir(),'festival-check-'));
  let browser;
  try {
    const records = [];
    for (const mode of modes) {
      const location = path.join(home,mode);
      records.push({location,manifest:await build(location,mode),samples:[]});
    }
    browser = await startChromium();
    for (const scenario of input) {
      for (let i = 1; i <= scenario.samples; i++) {
        for (const record of records) record.samples.push(await perform(browser,record.location,scenario,i));
      }
    }
    const results = records.map(item => judge(item.manifest,input,item.samples,limits));
    const evidence = records.map(({manifest,samples}) => ({manifest,samples}));
    const comparison = results.length === 2 ? paired(...results,evidence[0].samples,evidence[1].samples) : null;
    const report = {schema:1,at:new Date().toISOString(),results,evidence,comparison,pass:results.every(result => result.pass)};
    return {report,directory:await persist(output,report)};
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      await rm(home,{recursive:true,force:true});
    }
  }
}
