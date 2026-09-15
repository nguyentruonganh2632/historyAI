import { readdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { runProcess } from '../app/src/core/process.mjs';
import { ROOT_DIR } from '../app/src/core/fs.mjs';

async function collect(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (['node_modules', 'projects', 'temp', 'vendor', 'profiles', '.git', '.venv', 'cache'].includes(entry.name)) continue;
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await collect(target));
    else if (/\.(mjs|js)$/.test(entry.name)) result.push(target);
  }
  return result;
}

let failed = false;
for (const file of await collect(ROOT_DIR)) {
  const result = await runProcess(process.execPath, ['--check', file], { timeoutMs: 30_000 });
  if (result.code !== 0) {
    failed = true;
    console.error(result.stderr);
  }
}
if (failed) process.exitCode = 1;
else console.log('All JavaScript modules passed syntax checks.');
