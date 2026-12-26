import fs from 'node:fs/promises';
import path from 'node:path';
import { homeSchema } from '../shared/home';

export async function readHome() {
  const home = process.env.PASEO_HOME;
  if (!home) throw new Error('PASEO_HOME is not set');
  return homeSchema.parse(JSON.parse(await fs.readFile(path.join(home, 'workbarn-home.json'), 'utf8')));
}
