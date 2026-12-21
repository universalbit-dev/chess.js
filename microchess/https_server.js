const express = require('express');
const fs = require('fs-extra');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');

const app = express();
const TARGET_HTTP_PORT = parseInt(process.env.PORT, 10) || 3000;
const TARGET_HTTPS_PORT = parseInt(process.env.HTTPS_PORT, 10) || 3443;

const RANDOMCHESS_PATH = path.resolve(__dirname, 'randomchess.json');
const DIST_BUNDLE_PATH = path.resolve(__dirname, 'dist', 'bundle.js');
const CERT_KEY_PATH = path.resolve(__dirname, 'certs/server.key');
const CERT_CRT_PATH = path.resolve(__dirname, 'certs/server.crt');

let latestGameCache = null;
let customHttpsPort = TARGET_HTTPS_PORT;

async function updateEngineCache() {
  try {
    if (!(await fs.pathExists(RANDOMCHESS_PATH))) {
      latestGameCache = { status: 'waiting', message: 'randomchess.json not found yet.' };
      return;
    }
    const rawData = await fs.readFile(RANDOMCHESS_PATH, 'utf8');
    if (!rawData.trim()) return;

    const games = JSON.parse(rawData);
    if (Array.isArray(games) && games.length > 0) {
      latestGameCache = games[games.length - 1];
    } else {
      latestGameCache = { status: 'waiting', message: 'Log array is empty.' };
    }
  } catch (err) {
    latestGameCache = { status: 'error', message: 'Parsing delta sync lag.', details: err.message };
  }
}

updateEngineCache();

if (fs.existsSync(RANDOMCHESS_PATH)) {
  fs.watchFile(RANDOMCHESS_PATH, { interval: 1000 }, (curr, prev) => {
    if (curr.mtime !== prev.mtime) updateEngineCache();
  });
} else {
  const watchInterval = setInterval(async () => {
    if (await fs.pathExists(RANDOMCHESS_PATH)) {
      await updateEngineCache();
      fs.watchFile(RANDOMCHESS_PATH, { interval: 1000 }, (curr, prev) => {
        if (curr.mtime !== prev.mtime) updateEngineCache();
      });
      clearInterval(watchInterval);
    }
  }, 2000);
}

const redirectApp = express();
redirectApp.use((req, res) => {
  if (!req.headers.host) return res.status(400).send('Bad Request');
  const hostWithNoPort = req.headers.host.split(':')[0];
  const secureUrl = `https://${hostWithNoPort}:${customHttpsPort}${req.url}`;
  res.redirect(301, secureUrl);
});

// Explicit no-store for live JSON telemetry so browsers never read stale data
app.get('/randomchess.json', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!fs.existsSync(RANDOMCHESS_PATH)) {
    return res.status(404).json({ error: 'randomchess.json not found' });
  }
  res.type('application/json').sendFile(RANDOMCHESS_PATH);
});

// Explicit JS MIME guard for the Webpack bundle
app.get('/dist/bundle.js', (req, res) => {
  if (!fs.existsSync(DIST_BUNDLE_PATH)) {
    return res.status(404).type('text/plain').send('dist/bundle.js not built yet. Run npm run build.');
  }
  res.setHeader('Cache-Control', 'no-cache');
  res.type('application/javascript; charset=utf-8').sendFile(DIST_BUNDLE_PATH);
});

app.use(
  express.static(__dirname, {
    setHeaders(res, filePath) {
      if (filePath.endsWith('.js') || filePath.endsWith('.mjs')) {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      } else if (filePath.endsWith('.json')) {
        res.setHeader('Cache-Control', 'no-store');
      }
    }
  })
);

app.get('/', (req, res) => {
  res.sendFile(path.resolve(__dirname, 'microchess.html'));
});

app.get('/api/live-game', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(latestGameCache || { status: 'initializing' });
});

// Avoid returning HTML for missing static assets
app.use((req, res) => {
  if (req.path.startsWith('/dist/') || req.path.endsWith('.js') || req.path.endsWith('.json')) {
    return res.status(404).type('text/plain').send('Not Found');
  }
  res.status(404).sendFile(path.resolve(__dirname, 'microchess.html'));
});

function findAvailablePort(startPort) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        resolve(findAvailablePort(startPort + 1));
      }
    });
    server.once('listening', () => {
      server.close(() => resolve(startPort));
    });
    server.listen(startPort, '0.0.0.0');
  });
}

(async function bootSecureStack() {
  if (!fs.existsSync(CERT_KEY_PATH) || !fs.existsSync(CERT_CRT_PATH)) {
    console.error('[Critical Error] Security assets missing inside ./certs/. Please run ./make-certs.sh first.');
    process.exit(1);
  }

  try {
    const finalHttpPort = await findAvailablePort(TARGET_HTTP_PORT);
    customHttpsPort = await findAvailablePort(TARGET_HTTPS_PORT);

    const sslOptions = {
      key: fs.readFileSync(CERT_KEY_PATH),
      cert: fs.readFileSync(CERT_CRT_PATH)
    };

    https.createServer(sslOptions, app).listen(customHttpsPort, '0.0.0.0', () => {
      console.log('\x1b[32m%s\x1b[0m', `[HTTPS Context] Enforced Secure Connection: https://localhost:${customHttpsPort}`);
    });

    http.createServer(redirectApp).listen(finalHttpPort, '0.0.0.0', () => {
      console.log('\x1b[33m%s\x1b[0m', `[HTTP Redirector] Routing unsecure entries from port ${finalHttpPort} -> ${customHttpsPort}`);
    });
  } catch (sslErr) {
    console.error(`[SSL Error] Key compilation crash: ${sslErr.message}`);
    process.exit(1);
  }
})();

