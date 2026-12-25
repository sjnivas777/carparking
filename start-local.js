import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(fileURLToPath(import.meta.url));

console.log('Starting Car Parking Management System...');
console.log('  Backend API : http://127.0.0.1:3000/api/health');
console.log('  Frontend UI : http://127.0.0.1:5173');
console.log('  Press Ctrl+C to stop both servers.\n');

const children = [
  spawn(process.execPath, ['server.js'], { cwd: join(root, 'parking-backend'), stdio: 'inherit' }),
  spawn(process.execPath, [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), '--host', '127.0.0.1'], { cwd: root, stdio: 'inherit' })
];

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    try { child.kill(); } catch { /* ignore */ }
  }
  process.exitCode = code;
}

for (const child of children) {
  child.on('error', e => {
    console.error('Process error:', e.message);
    stop(1);
  });
  child.on('exit', code => {
    if (!stopping && code && code !== 0) {
      console.error('A server exited with code', code);
      stop(code);
    }
  });
}

process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
