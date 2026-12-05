import fs from 'node:fs';
import { releaseManifest, verifyRelease } from '../../packages/desktop/src/process/services/workbarn/releaseSafety';
async function main(): Promise<void> {
  const [operation, release, receipt, selection] = process.argv.slice(2);
  if (operation === '--verify') {
    // Progress lines keep the caller's stall detector alive while Windows Defender slows the reads.
    await verifyRelease(release, receipt, JSON.parse(fs.readFileSync(selection, 'utf8')), (hashed, total) =>
      console.log(`hashed ${hashed}/${total} files`)
    );
    console.log('Candidate files and approvals verified.');
  } else if (operation === '--manifest')
    console.log(JSON.stringify({ files: Object.keys(await releaseManifest(release)).length }));
  else throw new Error('Unknown integrity operation.');
}
void main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
