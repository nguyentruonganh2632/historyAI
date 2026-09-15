import { spawn } from 'node:child_process';
import { HistoryAIError } from './errors.mjs';

export function runProcess(command, args, {
  cwd,
  env = process.env,
  timeoutMs = 600_000,
  errorCode = 'PROCESS_FAILED',
  onOutput,
} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, shell: false, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      child.kill();
      settled = true;
      reject(new HistoryAIError(`Process timed out after ${timeoutMs} ms.`, {
        code: `${errorCode}_TIMEOUT`, details: { command, timeoutMs },
      }));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      const value = chunk.toString();
      stdout += value;
      onOutput?.('stdout', value);
    });
    child.stderr.on('data', (chunk) => {
      const value = chunk.toString();
      stderr += value;
      onOutput?.('stderr', value);
    });
    child.on('error', (error) => {
      if (settled) return;
      clearTimeout(timer);
      settled = true;
      reject(new HistoryAIError(`Unable to start process: ${error.message}`, {
        code: error.code === 'ENOENT' ? 'EXECUTABLE_NOT_FOUND' : errorCode,
        details: { command }, cause: error,
      }));
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      clearTimeout(timer);
      settled = true;
      resolve({ code, signal, stdout, stderr });
    });
  });
}
