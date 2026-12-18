import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The deployer grants the new instance ownership only after retiring the old one.
// Outside the production deployment, Nest retains its normal startup behaviour.
const dir = process.env.KPI_RELEASE_DIR;
const busyChecks: Array<() => boolean> = [];
let draining = false;

export function jobsEnabled() {
  return !dir || (!draining && existsSync(join(dir, 'jobs.on')));
}

export function whenActive(start: () => void | Promise<void>, busy: () => boolean) {
  if (!dir) return start();
  busyChecks.push(busy);
  if (jobsEnabled()) return start();
  const timer = setInterval(() => {
    if (!jobsEnabled()) return;
    clearInterval(timer);
    void Promise.resolve(start()).catch((error) => {
      console.error('Error al activar tareas', error);
      process.exit(1);
    });
  }, 500);
  timer.unref();
}

if (dir) {
  process.once('SIGUSR2', () => {
    draining = true;
    const timer = setInterval(() => {
      if (busyChecks.some((check) => check())) return;
      clearInterval(timer);
      writeFileSync(join(dir, 'drained'), String(process.pid));
    }, 250);
  });
}
