const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

test('only the promoted instance starts jobs and work drains before retirement', async (t) => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'kpi-worker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.KPI_RELEASE_DIR = dir;
  const { jobsEnabled, whenActive } = require('../dist/deployment');
  let starts = 0;
  let busy = true;
  whenActive(() => starts++, () => busy);
  await delay(600);
  assert.equal(starts, 0);
  fs.writeFileSync(path.join(dir, 'jobs.on'), '');
  await delay(1100);
  assert.equal(starts, 1);
  assert.equal(jobsEnabled(), true);
  process.emit('SIGUSR2');
  assert.equal(jobsEnabled(), false);
  await delay(400);
  assert.equal(fs.existsSync(path.join(dir, 'drained')), false);
  busy = false;
  await delay(400);
  assert.equal(fs.readFileSync(path.join(dir, 'drained'), 'utf8'), String(process.pid));
});
