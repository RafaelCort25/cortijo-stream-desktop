/**
 * Drive headless Edge over CDP: open the catalogue, click the subtitle menu and
 * capture a real screenshot. Headless `--screenshot` cannot click or wait for
 * media network, so this script talks the protocol directly.
 *
 * Usage: node cdp-shot.mjs <url> <outPng> [--click=<aria-label>]
 */

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const url = process.argv[2];
const out = process.argv[3];
const clickArg = process.argv.find(arg => arg.startsWith('--click='));
const clickLabel = clickArg === undefined ? null : clickArg.slice('--click='.length);
const itemArg = process.argv.find(arg => arg.startsWith('--item='));
const itemText = itemArg === undefined ? null : itemArg.slice('--item='.length);
const scrollArg = process.argv.find(arg => arg.startsWith('--scroll='));
const scrollTimes = scrollArg === undefined ? 0 : Number(scrollArg.slice('--scroll='.length));
const seekArg = process.argv.find(arg => arg.startsWith('--seek='));
const seekTo = seekArg === undefined ? null : Number(seekArg.slice('--seek='.length));
const hoverArg = process.argv.find(arg => arg.startsWith('--hover='));
const hoverSelector = hoverArg === undefined ? null : hoverArg.slice('--hover='.length);
const evalArg = process.argv.find(arg => arg.startsWith('--eval='));
const evalFileArg = process.argv.find(arg => arg.startsWith('--evalfile='));
const evalScript = evalFileArg !== undefined
  ? readFileSync(evalFileArg.slice('--evalfile='.length), 'utf8')
  : evalArg === undefined ? null : evalArg.slice('--eval='.length);
const shouldReload = process.argv.includes('--reload');
const preDataArg = process.argv.find(arg => arg.startsWith('--predata='));
const preData = preDataArg === undefined ? null : preDataArg.slice('--predata='.length);

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 9333;
const profile = mkdtempSync(join(tmpdir(), 'cortijo-cdp-'));

const browser = spawn(EDGE, [
  '--headless=new',
  '--disable-gpu',
  '--mute-audio',
  '--autoplay-policy=no-user-gesture-required',
  '--window-size=1280,860',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${profile}`,
  'about:blank',
], { stdio: 'ignore' });

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitForDevtools() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (response.ok) return;
    } catch {
      // Browser still starting.
    }
    await sleep(250);
  }
  throw new Error('devtools endpoint never answered');
}

async function newTarget(targetUrl) {
  const response = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(targetUrl)}`, { method: 'PUT' });
  if (!response.ok) throw new Error(`cannot create target: ${response.status}`);
  return response.json();
}

try {
  await waitForDevtools();
  const target = await newTarget('about:blank');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    if (message.id === undefined) return;
    const entry = pending.get(message.id);
    if (entry === undefined) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve(message.result);
  });

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url });
  // Storage must exist before the app mounts, so it is injected on new documents
  // and the page is reloaded once.
  if (preData !== null) {
    await send('Page.addScriptToEvaluateOnNewDocument', { source: preData });
    await send('Page.reload', { ignoreCache: true });
    await sleep(10000);
  } else {
    // Real time, not virtual: the player needs network, manifest parsing, MSE.
    await sleep(12000);
  }

  const report = await send('Runtime.evaluate', {
    expression: `(() => {
      const subs = document.querySelector('[aria-label="Subtítulos"]');
      const audio = document.querySelector('[aria-label="Pista de audio"]');
      const video = document.querySelector('video');
      return JSON.stringify({
        modal: document.querySelector('[role="dialog"]') !== null,
        subs: subs === null ? null : subs.textContent.trim(),
        audio: audio === null ? null : audio.textContent.trim(),
        videoReady: video === null ? 0 : video.readyState,
        videoTime: video === null ? 0 : Math.round(video.currentTime * 10) / 10,
        sizes: video === null ? '0x0' : video.videoWidth + 'x' + video.videoHeight,
      });
    })()`,
    returnByValue: true,
  });
  console.log('STATE', report.result.value);

  if (clickLabel !== null) {
    await send('Runtime.evaluate', {
      expression: `document.querySelector('[aria-label="${clickLabel}"]')?.click()`,
    });
    await sleep(700);
    const menu = await send('Runtime.evaluate', {
      expression: `(() => {
        const items = [...document.querySelectorAll('[role="menuitemradio"]')].map(n => n.textContent.trim());
        return JSON.stringify({ items, checked: [...document.querySelectorAll('[role="menuitemradio"][aria-checked="true"]')].map(n => n.textContent.trim()) });
      })()`,
      returnByValue: true,
    });
    console.log('MENU', menu.result.value);
  }

  // Scroll the document N times, waiting for the grid to fetch the next page.
  if (scrollTimes > 0) {
    const count = async () => {
      const result = await send('Runtime.evaluate', {
        expression: `document.querySelectorAll('[data-card-id]').length`,
        returnByValue: true,
      });
      return result.result.value;
    };
    console.log('CARDS before', await count());
    for (let step = 0; step < scrollTimes; step += 1) {
      await send('Runtime.evaluate', { expression: 'window.scrollTo(0, document.body.scrollHeight)' });
      await sleep(1800);
    }
    const result = await send('Runtime.evaluate', {
      expression: `(() => {
        const ids = [...document.querySelectorAll('[data-card-id]')].map(n => n.dataset.cardId);
        return JSON.stringify({ cards: ids.length, unique: new Set(ids).size });
      })()`,
      returnByValue: true,
    });
    console.log('CARDS after', result.result.value);
  }

  if (itemText !== null) {
    const clicked = await send('Runtime.evaluate', {
      expression: `(() => {
        const nodes = [...document.querySelectorAll('[role="menuitemradio"]')];
        const target = nodes.find(node => node.textContent.trim().startsWith(${JSON.stringify(itemText)}));
        if (target === undefined) return 'not-found';
        target.click();
        return 'clicked';
      })()`,
      returnByValue: true,
    });
    console.log('ITEM', clicked.result.value);
    await sleep(2500);
    if (seekTo !== null) {
      await send('Runtime.evaluate', {
        expression: `(() => { const v = document.querySelector('video'); if (v) { v.currentTime = ${seekTo}; v.play().catch(() => {}); } })()`,
      });
      await sleep(2500);
    }
    const textTracks = await send('Runtime.evaluate', {
      expression: `(() => {
        const video = document.querySelector('video');
        const list = video === null ? [] : [...video.textTracks];
        return JSON.stringify(list.map(track => ({
          kind: track.kind, label: track.label, lang: track.language,
          mode: track.mode, cues: track.cues === null ? 0 : track.cues.length,
          active: track.activeCues === null ? 0 : track.activeCues.length,
          activeText: track.activeCues === null || track.activeCues.length === 0 ? null : track.activeCues[0].text,
        })));
      })()`,
      returnByValue: true,
    });
    console.log('TEXTTRACKS', textTracks.result.value);
  }

  // Arbitrary setup before the capture (seeding storage, choosing a tab).
  if (evalScript !== null) {
    const result = await send('Runtime.evaluate', {
      expression: evalScript,
      awaitPromise: true,
      returnByValue: true,
    });
    console.log('EVAL', JSON.stringify(result.result.value ?? result.result.description ?? null));
    if (shouldReload) {
      await send('Page.reload', { ignoreCache: true });
      await sleep(9000);
    } else {
      await sleep(600);
    }
  }

  // Real pointer move, so :hover styles apply before the capture.
  if (hoverSelector !== null) {
    // Bring the target into view first: after a scroll its rect can be off-screen
    // and the synthetic pointer would land on empty space.
    await send('Runtime.evaluate', {
      expression: `document.querySelector(${JSON.stringify(hoverSelector)})?.scrollIntoView({ block: 'center' })`,
    });
    await sleep(600);
    const box = await send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(hoverSelector)});
        if (el === null) return null;
        const rect = el.getBoundingClientRect();
        return JSON.stringify({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
      })()`,
      returnByValue: true,
    });
    if (box.result.value !== null) {
      const point = JSON.parse(box.result.value);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none' });
      await sleep(800);
      console.log('HOVER', hoverSelector, JSON.stringify(point));
    } else {
      console.log('HOVER missed', hoverSelector);
    }
  }

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log('SHOT', out);
  socket.close();
} finally {
  browser.kill();
  await sleep(500);
}
