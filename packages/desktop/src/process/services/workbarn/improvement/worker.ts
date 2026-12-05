import path from 'node:path';
import { MemoryStore } from '../memory/MemoryStore';
import { StateStore } from '../stateStore';
import { SelfImprovement } from './SelfImprovement';
const value = (name: string): string => process.argv[process.argv.indexOf(name) + 1] || '';
const root = value('--root'),
  data = value('--data'),
  state = value('--state');
if (![root, data, state].every(path.isAbsolute)) throw new Error('Absolute worker paths are required.');
void new SelfImprovement(root, new MemoryStore(root, data), new StateStore(state))
  .plan(value('--task'))
  .catch((error) => {
    process.stderr.write((error as Error).message + '\n');
    process.exitCode = 1;
  });
