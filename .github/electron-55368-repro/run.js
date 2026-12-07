// Repro for electron/electron#55368.
//
// Launches the prebuilt Electron binary (default app) with a file:// page,
// several times in a row. The page loads a local script and a script from a
// localhost server; that script calls back to the server. A launch that does
// not call back within TIMEOUT_MS counts as hung.
//
// Environment:
//   RUNS            launches (default 5)
//   STOP_FILE       stop launching once this file exists (with a large RUNS,
//                   to keep launching while something else runs)
//   TIMEOUT_MS      time before a launch counts as hung (default 30000)
//   ELECTRON_LOG_DIR  write Chromium's verbose log (--v=1) per launch here
//   VARIANT         bare (default): a plain page. testem: the page structure
//                   of testem's examples/electron (needs page-testem.html and
//                   qunit).
//   ON_HANG         what to do with a hung launch before killing it:
//                   none (default), or poke: wait 10s more (does it recover on
//                   its own?), then SIGSTOP/SIGCONT the browser process and
//                   wait 5s, then SIGSTOP/SIGCONT each renderer and wait 10s.
//   SAMPLE_ON_HANG  1: on macOS, `sample` every Electron process of a launch
//                   that is still hung, into ELECTRON_LOG_DIR.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

const electronPath = require('electron');
const RUNS = Number(process.env.RUNS || 5);
const STOP_FILE = process.env.STOP_FILE;
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 30000);
const LOG_DIR = process.env.ELECTRON_LOG_DIR;
const VARIANT = process.env.VARIANT || 'bare';
const ON_HANG = process.env.ON_HANG || 'none';
const SAMPLE_ON_HANG = process.env.SAMPLE_ON_HANG === '1' && process.platform === 'darwin';

let beacon = null;
let onBeacon = null;
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/remote.js')) {
    res.writeHead(200, { 'Content-Type': 'application/javascript' });
    res.end(`fetch('http://localhost:${server.address().port}/beacon?local=' + !!window.localLoaded);`);
  } else if (req.url.startsWith('/beacon')) {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
    res.end();
    beacon = req.url;
    if (onBeacon) onBeacon();
  } else {
    res.writeHead(404);
    res.end();
  }
});

const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

// Resolves true if the beacon arrives within ms.
function waitForBeacon(ms) {
  if (beacon) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      onBeacon = null;
      resolve(false);
    }, ms);
    onBeacon = () => {
      clearTimeout(timer);
      onBeacon = null;
      resolve(true);
    };
  });
}

// The Electron processes of one launch: the browser process and its helpers.
function processes(browserPid) {
  const out = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' });
  const list = [{ pid: browserPid, name: 'browser' }];
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!m || Number(m[2]) !== browserPid) continue;
    const type = (m[3].match(/--type=([\w-]+)/) || [])[1] || 'helper';
    const service = (m[3].match(/--utility-sub-type=([\w.]+)/) || [])[1];
    list.push({ pid: Number(m[1]), name: service ? `${type}(${service})` : type });
  }
  return list;
}

function poke(proc) {
  process.kill(proc.pid, 'SIGSTOP');
  process.kill(proc.pid, 'SIGCONT');
  log(`  sent SIGSTOP/SIGCONT to ${proc.name} ${proc.pid}`);
}

async function handleHang(child, i, start) {
  const since = () => `${Date.now() - start} ms after launch`;
  if (ON_HANG === 'poke') {
    if (await waitForBeacon(10000)) return `recovered on its own, ${since()}`;
    log('  still hung 10s later');
    const procs = processes(child.pid);
    log(`  processes: ${procs.map((p) => `${p.name} ${p.pid}`).join(', ')}`);
    poke(procs[0]);
    if (await waitForBeacon(5000)) return `recovered after poking the browser process, ${since()}`;
    log('  still hung 5s after poking the browser process');
    for (const p of procs.filter((p) => p.name === 'renderer')) poke(p);
    if (await waitForBeacon(10000)) return `recovered after poking the renderer, ${since()}`;
    log('  still hung 10s after poking the renderer');
  }
  if (SAMPLE_ON_HANG) {
    for (const p of processes(child.pid)) {
      const file = path.join(LOG_DIR || os.tmpdir(), `sample-${VARIANT}-${i}-${p.name.replace(/[^\w.-]+/g, '_')}-${p.pid}.txt`);
      try {
        execFileSync('sample', [String(p.pid), '3', '-file', file], { stdio: 'ignore' });
        log(`  sampled ${p.name} ${p.pid}`);
      } catch (e) {
        log(`  could not sample ${p.name} ${p.pid}: ${e.message}`);
      }
      if (beacon) return `recovered while sampling ${p.name}, ${since()}`;
    }
  }
  return beacon ? `recovered, ${since()}` : 'never recovered';
}

async function launch(port, i) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repro-'));
  let html;
  if (VARIANT === 'testem') {
    // Like testem's examples/electron/runtests.js: write the page to a temp
    // dir and add a <base> pointing back to this directory.
    html = fs.readFileSync(path.join(__dirname, 'page-testem.html'), 'utf8')
      .replace('<head>', '<head>\n<base href="' + pathToFileURL(__dirname + path.sep).href + '">');
  } else {
    fs.copyFileSync(path.join(__dirname, 'local.js'), path.join(dir, 'local.js'));
    html = fs.readFileSync(path.join(__dirname, 'page.html'), 'utf8');
  }
  const page = path.join(dir, 'page.html');
  fs.writeFileSync(page, html.replace('__PORT__', port));

  const args = [pathToFileURL(page).href + '?run=' + i + '&testemId=' + i];
  if (process.platform === 'linux') args.unshift('--no-sandbox');
  if (LOG_DIR) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    args.unshift('--enable-logging=file', '--log-file=' + path.join(LOG_DIR, `electron-${VARIANT}-${i}.log`), '--v=1');
  }
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  beacon = null;
  const start = Date.now();
  // Pipe output through this process, as testem's launcher does.
  const child = spawn(electronPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  const exited = new Promise((resolve) => child.once('exit', resolve));

  const ok = await waitForBeacon(TIMEOUT_MS);
  if (ok) {
    log(`run ${i}: OK after ${Date.now() - start} ms`);
  } else {
    log(`run ${i}: HUNG (no callback after ${TIMEOUT_MS} ms)`);
    log(`run ${i}: ${await handleHang(child, i, start)}`);
  }
  child.kill();
  // Don't wait forever for Electron to exit after SIGTERM.
  const killTimer = setTimeout(() => {
    log(`run ${i}: Electron still running 10s after SIGTERM, sending SIGKILL`);
    child.kill('SIGKILL');
  }, 10000);
  await exited;
  clearTimeout(killTimer);
  return ok;
}

server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  log(`Electron ${require('electron/package.json').version}, ${os.cpus().length} cores, ${RUNS} runs, variant ${VARIANT}, on hang: ${ON_HANG}`);
  let hung = 0;
  let runs = 0;
  while (runs < RUNS && !(STOP_FILE && fs.existsSync(STOP_FILE))) {
    runs++;
    if (!(await launch(port, runs))) hung++;
  }
  server.close();
  log(`${VARIANT}: ${hung} of ${runs} launches hung`);
  process.exit(hung ? 1 : 0);
});
