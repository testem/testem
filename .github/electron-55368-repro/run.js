// Launches the prebuilt Electron binary (default app) with a file:// page,
// several times in a row. The page loads a local script and a script from a
// localhost server; that script reports back. A launch that does not report
// within TIMEOUT_MS counts as hung.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const electronPath = require('electron');
const RUNS = Number(process.env.RUNS || 5);
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 30000);
const LOG_DIR = process.env.ELECTRON_LOG_DIR;
// bare: a plain page. testem: the same page structure as examples/electron.
const VARIANT = process.env.VARIANT || 'bare';

let onBeacon = null;
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/remote.js')) {
    res.writeHead(200, { 'Content-Type': 'application/javascript' });
    res.end(`fetch('http://localhost:${server.address().port}/beacon?local=' + !!window.localLoaded);`);
  } else if (req.url.startsWith('/beacon')) {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
    res.end();
    if (onBeacon) onBeacon(req.url);
  } else {
    res.writeHead(404);
    res.end();
  }
});

function launch(port, i) {
  return new Promise((resolve) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repro-'));
    let html;
    if (VARIANT === 'testem') {
      // Like examples/electron/runtests.js: write the page to a temp dir and
      // add a <base> pointing back to this directory.
      html = fs.readFileSync(path.join(__dirname, 'page-testem.html'), 'utf8')
        .replace('<head>', '<head>\n<base href="' + pathToFileURL(__dirname + path.sep).href + '">');
    } else {
      fs.copyFileSync(path.join(__dirname, 'local.js'), path.join(dir, 'local.js'));
      html = fs.readFileSync(path.join(__dirname, 'page.html'), 'utf8');
    }
    html = html.replace('__PORT__', port);
    const page = path.join(dir, 'page.html');
    fs.writeFileSync(page, html);

    const args = [pathToFileURL(page).href + '?run=' + i + '&testemId=' + i];
    if (process.platform === 'linux') args.unshift('--no-sandbox');
    if (LOG_DIR) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
      args.unshift('--enable-logging=file', '--log-file=' + path.join(LOG_DIR, `electron-${VARIANT}-${i}.log`), '--v=1');
    }
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;

    const start = Date.now();
    // Pipe output through this process, as runtests.js does.
    const child = spawn(electronPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(process.stdout);
    child.stderr.pipe(process.stderr);
    const timer = setTimeout(() => finish(false), TIMEOUT_MS);
    onBeacon = (url) => finish(true, url);

    function finish(ok, url) {
      clearTimeout(timer);
      onBeacon = null;
      const ms = Date.now() - start;
      console.log(`run ${i}: ${ok ? 'OK' : 'HUNG'} after ${ms} ms${url ? ' ' + url : ''}`);
      child.once('exit', () => resolve(ok));
      if (!ok && process.env.SAMPLE_ON_HANG && process.platform === 'darwin') {
        // Sample every Electron process before killing it.
        require('child_process').execSync(
          `for p in $(pgrep -f '${electronPath.replace(/'/g, '')}|Electron Helper'); do sample $p 3 -file "${LOG_DIR || os.tmpdir()}/sample-${VARIANT}-${i}-$p.txt" >/dev/null 2>&1 || true; done`,
          { stdio: 'inherit', shell: '/bin/bash' });
      }
      child.kill();
    }
  });
}

server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  console.log(`Electron ${require('electron/package.json').version}, ${os.cpus().length} cores, ${RUNS} runs, variant ${VARIANT}`);
  let hung = 0;
  for (let i = 1; i <= RUNS; i++) {
    if (!(await launch(port, i))) hung++;
  }
  server.close();
  console.log(`${VARIANT}: ${hung} of ${RUNS} launches hung`);
  process.exit(hung ? 1 : 0);
});
