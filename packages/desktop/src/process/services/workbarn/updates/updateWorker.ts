import path from 'node:path';
import fs from 'node:fs';
import { WorkbarnService } from '../index';
import { checkUpstreams } from './UpstreamService';
const index = process.argv.indexOf('--root');
const root = index >= 0 ? process.argv[index + 1] : process.env.WORKBARN_PROJECT_ROOT;
if (!root || !path.isAbsolute(root)) throw new Error('An absolute platform root is required.');
const service = new WorkbarnService(root);
const log = path.join(service.store.root, 'worker.log');
let operation: Promise<unknown>;
if (process.argv.includes('--analyse'))
  operation = service.job('Analysing candidates', () => service.integration.analyse(true));
else if (process.argv.includes('--prepare')) {
  const position = process.argv.indexOf('--ids');
  const ids = JSON.parse(Buffer.from(process.argv[position + 1] || '', 'base64').toString('utf8')) as string[];
  operation = service.job('Preparing approved update', () => service.integration.prepare(ids));
} else
  operation = process.argv.includes('--no-analysis')
    ? service.job('Checking upstreams', () => checkUpstreams(service.store))
    : service.check();
operation
  .then(() => fs.appendFileSync(log, new Date().toISOString() + ' completed\n'))
  .catch((error: Error) => {
    fs.appendFileSync(log, new Date().toISOString() + ' ' + error.message + '\n');
    process.exitCode = 1;
  });
