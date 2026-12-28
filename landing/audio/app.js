import { audioCopy } from './copy.js';
import { nextResult, dropResult, cleanResults } from './results.js';

const c = audioCopy[document.documentElement.lang] || audioCopy.en;
const $ = selector => document.querySelector(selector);
const workspace = $('#audio-workspace');
const picker = $('#audio-file');
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const time = seconds => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
const formatText = text => text.replace('{format}', info?.format.toUpperCase() || '');
const say = text => { $('#audio-announcement').textContent = text; };
const icons = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 11 7-11 7Z" fill="currentColor" stroke="none"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14M16 5v14" stroke-width="3"/></svg>',
  download: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M5 16v5h14v-5"/></svg>',
};
let state = 'empty', phase = '', percent = null, remaining = null, errorCode = '';
let file, info, worker, startupTimer, autoRun = false;
const encoders = new Map();
let originalURL, resultURL, resultName, listening = 'processed';
let supported = null;
// The preview plays through one of these. Only a video's is ever on the page.
const audio = new Audio();
audio.preload = 'metadata';
const video = document.createElement('video');
video.preload = 'auto';
video.playsInline = true;
let player = audio;
const busy = () => ['checking', 'working'].includes(state);
const plural = new Intl.PluralRules(document.documentElement.lang === 'ar' ? 'ar' : 'en');
// Shown once the first window is done: whole minutes, rounded up.
function timeLeft(seconds) {
  if (seconds === null) return '';
  if (seconds < 60) return c.left.soon;
  const minutes = Math.ceil(seconds / 60);
  return (c.left[plural.select(minutes)] || c.left.other).replace('{n}', minutes);
}

// Keep the screen on while a file is processed: phones pause hidden pages.
// Best effort; the lock is released whenever the page is hidden, so it is
// taken again when the page comes back.
let wakeLock = null, waking = false;
async function keepAwake() {
  if (wakeLock || waking || state !== 'working' || document.visibilityState !== 'visible') return;
  waking = true;
  try {
    wakeLock = await navigator.wakeLock?.request('screen') ?? null;
    wakeLock?.addEventListener('release', () => { wakeLock = null; });
    if (state !== 'working') allowSleep();
  } catch { wakeLock = null; } finally { waking = false; }
}
function allowSleep() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}
document.addEventListener('visibilitychange', keepAwake);

// MediaBunny starts an encoder for the initial check and another for the export.
// Keep each port alive only for the lifetime of its encoder.
function stopEncoder(encoder) {
  encoder.terminate();
  encoders.get(encoder).close();
  encoders.delete(encoder);
}
function startEncoder(url, port) {
  let encoder;
  try { encoder = new Worker(url); }
  catch {
    port.close();
    return showError('encode-unsupported');
  }
  encoders.set(encoder, port);
  encoder.onmessage = ({ data }) => port.postMessage(data);
  encoder.onerror = event => {
    event.preventDefault();
    if (encoders.has(encoder)) showError('encode-unsupported');
  };
  port.onmessage = ({ data }) => {
    // A queued message can arrive after cancellation or completion closed the port.
    if (!encoders.has(encoder)) return;
    if (data === 'terminate') stopEncoder(encoder);
    else encoder.postMessage(data);
  };
}
function stopWorker() {
  allowSleep();
  clearTimeout(startupTimer);
  worker?.terminate();
  for (const encoder of encoders.keys()) stopEncoder(encoder);
  worker = undefined;
}
function releaseMedia() {
  player.pause();
  player.removeAttribute('src');
  player.load();
  if (originalURL) URL.revokeObjectURL(originalURL);
  if (resultURL) URL.revokeObjectURL(resultURL);
  originalURL = resultURL = undefined;
  dropResult();
}
function button(action, text, primary = false, disabled = false) {
  return `<button type="button" class="${primary ? 'button audio-primary' : 'audio-text'}" data-action="${action}"${disabled ? ' disabled' : ''}>${text}</button>`;
}
function row(change = false) {
  if (!file) return '';
  return `<div class="audio-file-row"><span class="audio-file-type">${info ? info.format.toUpperCase() : '—'}</span><div class="audio-file-info"><p class="audio-file-name" dir="auto" title="${escape(file.name)}">${escape(file.name)}</p><p class="audio-meta"><bdi>${info ? time(info.length) + ' · ' : ''}${(file.size / 1024 / 1024).toFixed(1)} MB</bdi></p></div>${change ? button('choose', c.change) : ''}</div><hr>`;
}
function render(focus = false) {
  const previousAction = workspace.contains(document.activeElement) ? document.activeElement.dataset.action : null;
  workspace.dataset.state = state;
  workspace.setAttribute('aria-busy', String(busy()));
  let html = '';
  if (state === 'empty') {
    html = `<div class="audio-empty"><div><h2>${c.drop}</h2><p class="audio-small">${c.types}</p></div>${button('choose', c.choose, true, supported === false)}<p class="audio-hint">${c.limits}</p></div>`;
  } else if (state === 'unsupported') {
    html = `<div class="audio-empty"><h2>${c.browserTitle}</h2><p class="audio-small">${c.browserCopy}</p>${button('choose', c.unavailable, true, true)}</div>`;
  } else if (state === 'ready') {
    html = `${row(true)}<div class="audio-ready"><p class="audio-small">${formatText(info.video ? c.outputVideo : c.output)}</p>${button('run', c.remove, true)}<p class="audio-hint">${c.first}</p></div>`;
  } else if (busy()) {
    const label = state === 'checking' ? 'checking' : phase;
    html = `${row()}<div class="audio-progress-content"><div class="audio-status-heading"><h2>${c[label]}</h2><span class="audio-percent" aria-hidden="true">${percent === null ? '' : percent + '%'}</span></div><progress max="100"${percent === null ? '' : ` value="${percent}"`} aria-label="${c[label]}"></progress><p class="audio-small" id="audio-progress-copy">${c[label + 'Copy']}</p>${label === 'processing' ? `<p class="audio-small" id="audio-remaining">${timeLeft(remaining)}</p>` : ''}</div><div class="audio-cancel">${button('cancel', c.cancel)}</div>`;
  } else if (state === 'done') {
    html = `${row()}<h2>${c.done}</h2><div class="audio-listen" role="group" aria-label="${c.compare}"><button type="button" data-action="processed" aria-pressed="true">${c.processed}</button><button type="button" data-action="original" aria-pressed="false">${c.original}</button></div>${info.video ? '<div class="audio-picture" data-action="play"></div>' : ''}<div class="audio-player" dir="ltr"><button type="button" class="audio-play" data-action="play" aria-label="${c.play}">${icons.play}</button><input type="range" min="0" max="${info.length}" step="0.1" value="0" aria-label="${c.seek}" id="audio-seek"><span class="audio-time"><span id="audio-elapsed">0:00</span> / ${time(info.length)}</span></div><p class="audio-small" id="audio-preview-error" role="status" hidden></p><div class="audio-done-actions"><a class="button audio-primary" href="${resultURL}" download="${escape(resultName)}">${icons.download}${formatText(c.downloadFile)}</a>${button('reset', c.another)}</div>`;
  } else if (state === 'error') {
    const retryable = !errorCode.startsWith('file-') && errorCode !== 'decode-unsupported';
    html = `${row()}<div class="audio-error" role="alert"><h2>${retryable ? c.failed : c.errorTitle}</h2><p class="audio-small">${c.errors[errorCode] || c.errors.processing}</p></div><div class="audio-done-actions">${retryable ? button('retry', c.retry, true) : ''}${button('choose', c.another, !retryable)}</div>`;
  }
  workspace.innerHTML = html;
  workspace.querySelector('.audio-picture')?.append(video);
  if (focus) (workspace.querySelector('button:not(:disabled), a') || workspace).focus({ preventScroll: true });
  else if (previousAction) workspace.querySelector(`[data-action="${previousAction}"]`)?.focus({ preventScroll: true });
}
function showError(code) {
  stopWorker();
  dropResult();
  autoRun = false;
  errorCode = code;
  state = 'error';
  render(true);
  say(c.errors[code] || c.errors.processing);
}
function startWorker() {
  stopWorker();
  try {
    if (!isSecureContext || !globalThis.Worker || !globalThis.WebAssembly) throw new Error('Unsupported');
    const current = worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    startupTimer = setTimeout(() => showError('runtime'), 15000);
    current.onmessage = ({ data, ports: [port] }) => {
      if (current !== worker) return;
      if (data.type === 'capability') {
        clearTimeout(startupTimer);
        supported = data.supported;
        if (!supported) return unavailable();
        if (file && state === 'checking') current.postMessage({ type: 'inspect', file });
      } else if (data.type === 'ready') {
        info = data.info;
        state = 'ready';
        render(true);
        say(c.ready);
        if (autoRun) { autoRun = false; run(); }
      } else if (data.type === 'progress') {
        const changed = state !== 'working' || phase !== data.phase;
        state = 'working'; phase = data.phase; percent = data.percent; remaining = data.remaining ?? null;
        keepAwake();
        if (changed) { render(); say(c[phase]); }
        else {
          const progress = workspace.querySelector('progress');
          if (percent === null) progress.removeAttribute('value'); else progress.value = percent;
          workspace.querySelector('.audio-percent').textContent = percent === null ? '' : percent + '%';
          const left = workspace.querySelector('#audio-remaining');
          if (left) left.textContent = timeLeft(remaining);
        }
      } else if (data.type === 'done') {
        resultURL = URL.createObjectURL(data.blob);
        originalURL = URL.createObjectURL(file);
        resultName = file.name.replace(/\.[^.]+$/, '') + '-musicless.' + info.format;
        listening = 'processed';
        player = info.video ? video : audio;
        if (info.video) video.style.aspectRatio = info.video.width / info.video.height;
        player.src = resultURL;
        state = 'done';
        stopWorker();
        render(true);
        say(c.done);
      } else if (data.type === 'encoder') startEncoder(data.url, port);
      else if (data.type === 'error') showError(data.code);
    };
    current.onerror = event => {
      event.preventDefault();
      if (current !== worker) return;
      showError(state === 'working' ? 'processing' : 'runtime');
    };
  } catch { unavailable(); }
}
function unavailable() {
  stopWorker(); supported = false; state = 'unsupported'; autoRun = false; render(); say(c.browserCopy);
}
async function chooseFile() {
  // On Android, Chrome asks to use the camera before it opens an input that takes
  // videos. Its newer picker goes straight to the files.
  const android = navigator.userAgentData?.platform === 'Android' || /\bAndroid\b/i.test(navigator.userAgent);
  if (android && window.showOpenFilePicker) try {
    const [handle] = await showOpenFilePicker({ types: [{ accept: { 'audio/*': ['.mp3', '.m4a'], 'video/*': ['.mp4', '.mov'] } }] });
    return selectFiles([await handle.getFile()]);
  } catch (error) { if (error.name === 'AbortError') return; }
  picker.value = '';
  picker.click();
}
function selectFiles(files) {
  if (!files.length || busy() || supported === false) return;
  releaseMedia();
  stopWorker();
  info = undefined;
  if (files.length !== 1) { file = undefined; return showError('file-multiple'); }
  file = files[0];
  inspectFile();
}
function inspectFile() {
  state = 'checking'; percent = null; render();
  startWorker();
}
function run() {
  if (state !== 'ready' || !worker) return;
  state = 'working'; phase = 'preflight'; percent = null; remaining = null;
  render(true); say(c.preflight);
  keepAwake();
  worker.postMessage({ type: 'run', resultName: info.video && nextResult() });
}
function reset() {
  stopWorker(); releaseMedia(); file = info = undefined; autoRun = false;
  picker.value = '';
  state = supported === false ? 'unsupported' : 'empty'; render(true);
}

// A pause or a source switch can interrupt play() before it starts.
function playPreview() {
  const source = player.src;
  player.play().catch(error => {
    if (error.name !== 'AbortError' && player.src === source) previewError();
  });
}
workspace.addEventListener('click', event => {
  const action = event.target.closest('[data-action]')?.dataset.action;
  if (action === 'choose') chooseFile();
  if (action === 'run') run();
  if (action === 'cancel') {
    stopWorker(); dropResult(); autoRun = false;
    if (state === 'checking') reset(); else inspectFile();
    say(c.canceled);
  }
  if (action === 'reset') reset();
  if (action === 'retry') {
    if (file) { autoRun = true; inspectFile(); }
    else { state = 'empty'; render(true); startWorker(); }
  }
  if (action === 'play') {
    if (player.paused) playPreview(); else player.pause();
  }
  if (action === 'processed' || action === 'original') {
    if (action === listening) return;
    // After the end, the other version starts over.
    const position = player.ended ? 0 : player.currentTime;
    const resume = !player.paused;
    player.pause(); listening = action;
    player.src = action === 'processed' ? resultURL : originalURL;
    player.currentTime = position;
    for (const btn of workspace.querySelectorAll('.audio-listen button')) btn.setAttribute('aria-pressed', String(btn.dataset.action === action));
    if (resume) playPreview();
  }
});
picker.addEventListener('change', () => selectFiles(picker.files));
workspace.addEventListener('dragover', event => {
  event.preventDefault();
  if (!busy() && supported !== false) workspace.classList.add('dragging');
});
workspace.addEventListener('dragleave', event => { if (!workspace.contains(event.relatedTarget)) workspace.classList.remove('dragging'); });
workspace.addEventListener('drop', event => { event.preventDefault(); workspace.classList.remove('dragging'); selectFiles(event.dataTransfer.files); });
// Just before the end: at the end itself, Safari shows the next picture, even if it was cut.
workspace.addEventListener('input', event => { if (event.target.id === 'audio-seek') player.currentTime = Math.min(event.target.value, info.length - 0.1); });
function updatePlayer() {
  const play = workspace.querySelector('.audio-play');
  if (!play) return;
  play.innerHTML = player.paused ? icons.play : icons.pause;
  play.setAttribute('aria-label', player.paused ? c.play : c.pause);
  $('#audio-seek').value = player.currentTime;
  // At the end of a trimmed file, Chrome's clock jumps past what was cut.
  $('#audio-elapsed').textContent = time(player.ended ? info.length : Math.min(player.currentTime, info.length));
}
function previewError(text = c.previewError) {
  const el = $('#audio-preview-error');
  if (el) { el.hidden = false; el.textContent = text; }
}
for (const element of [audio, video]) {
  for (const name of ['play', 'pause', 'ended', 'timeupdate', 'loadedmetadata']) element.addEventListener(name, updatePlayer);
  element.addEventListener('error', () => previewError());
  element.addEventListener('playing', () => {
    const message = $('#audio-preview-error');
    if (element === player && message?.textContent === c.previewError) message.hidden = true;
  });
}
// A browser that can't decode the picture (often a phone's HEVC) can still play the sound.
video.addEventListener('loadedmetadata', () => {
  const box = workspace.querySelector('.audio-picture');
  if (!box) return;
  box.hidden = !video.videoWidth;
  if (box.hidden) previewError(c.previewPicture);
});

const tabs = [...document.querySelectorAll('[data-mode]')];
function switchMode(mode, focus = false) {
  for (const tab of tabs) {
    const active = tab.dataset.mode === mode;
    tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1;
    if (active && focus) tab.focus();
  }
  $('#files-panel').hidden = mode !== 'files';
  $('#youtube-panel').hidden = mode !== 'youtube';
  for (const el of document.querySelectorAll('[data-youtube-section], [data-youtube-questions]')) el.hidden = mode !== 'youtube';
  document.querySelector('[data-files-questions]').hidden = mode !== 'files';
  if (mode === 'files') document.querySelector('.film iframe')?.remove();
  if (mode !== 'files') player.pause();
  if (mode === 'files' && supported === null && !worker) { cleanResults(); startWorker(); }
  for (const link of document.querySelectorAll('.language-options a')) link.hash = mode === 'files' ? 'files' : '';
}
for (const tab of tabs) {
  tab.addEventListener('click', () => { switchMode(tab.dataset.mode); history.replaceState(null, '', '#' + tab.dataset.mode); });
  tab.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - tabs.indexOf(tab);
    switchMode(tabs[index].dataset.mode, true);
    history.replaceState(null, '', '#' + tabs[index].dataset.mode);
  });
}
document.querySelector('a[href="#how"]').addEventListener('click', () => switchMode('youtube'));
function followModeHash() {
  switchMode(location.hash === '#files' ? 'files' : 'youtube');
  if (location.hash === '#android-setup') {
    const guide = $('#android-setup').closest('details');
    guide.open = true;
    guide.scrollIntoView();
  }
}
window.addEventListener('hashchange', () => {
  if (['#files', '#youtube', '#how', '#film', '#android-setup'].includes(location.hash)) followModeHash();
});
window.addEventListener('beforeunload', event => { if (busy()) { event.preventDefault(); event.returnValue = ''; } });
window.addEventListener('pagehide', () => { stopWorker(); releaseMedia(); });
window.addEventListener('pageshow', event => { if (event.persisted) reset(); });
render();
followModeHash();
