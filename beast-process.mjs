import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function runBeast(entry, payload) {
  const windows = process.platform === 'win32';
  return new Promise((resolve, reject) => {
    const child = spawn(windows ? 'py' : 'python3',
      [...(windows ? ['-3'] : []), '-B', '-X', 'utf8', fileURLToPath(entry)], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
    const timeout = setTimeout(() => child.kill(), 12_000);
    let report = '', diagnostic = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { report += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-1500); });
    child.once('error', reject);
    child.stdin.on('error', reject);
    child.once('close', status => {
      clearTimeout(timeout);
      if (status !== 0) {
        reject(new Error('Beast discovery failed.', { cause: diagnostic }));
        return;
      }
      try {
        resolve(JSON.parse(report));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}
