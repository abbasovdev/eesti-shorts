const feed = document.getElementById('feed');

async function load(path){
  const res = await fetch(path, {cache:'no-cache'});
  if (!res.ok) throw Object.assign(new Error(`${path}: ${res.status} ${res.statusText}`), {retryable:res.status!==404});
  return res;
}

const toSec = t => { const [h,m,r]=t.trim().split(':'); return +h*3600 + +m*60 + parseFloat(r.replace(',','.')); };
const parseSrt = (path, srt) => srt.replace(/\r/g,'').trim().split(/\n\s*\n/).map(block=>{
  const lines = block.trim().split('\n'), timing = lines.findIndex(l=>l.includes('-->'));
  if (timing<0) throw Object.assign(new Error(`${path}: no timing line in "${block.trim()}"`), {retryable:false});
  const [start,end] = lines[timing].split('-->');
  const text = lines.slice(timing+1).join(' ').replace(/^>>\s*/,'– ').replace(/\s>>\s*/g,' – ');
  return {s:toSec(start), e:toSec(end), text};
});

async function loadSubtitles(videoId, lang){
  const path = `subtitles/${videoId}/${lang}.srt`;
  return parseSrt(path, await (await load(path)).text());
}

async function loadSlices(video){
  const [et, en] = await Promise.all(['et','en'].map(lang=>loadSubtitles(video.id, lang)));
  const total = Math.ceil(et.at(-1).e);
  return Array.from({length:Math.ceil(total/sliceSeconds)}, (_,k)=>
    ({video, subs:{et, en}, s:k*sliceSeconds, e:Math.min((k+1)*sliceSeconds, total)}));
}

function showError(err){
  feed.className = 'ph';
  feed.textContent = `Could not load: ${err.message}`;
}

const {sliceSeconds, videos} = await load('config.json').then(res=>res.json()).catch(err=>{ showError(err); throw err; });
const CARDS_AHEAD = 3, RETRY_MS = 5000;
const slices = [], cards = [];
let nextVideo = 0, loading = false;

const icon = (name, body) => `<svg class="${name}" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
const langIcon = code => icon('cc', `<rect x="2" y="4" width="20" height="16" rx="3"/><text x="12" y="15.2" text-anchor="middle">${code}</text>`);

const captionsOpen = () => document.body.classList.contains('captionsOpen');
const pressed = lang => !document.body.classList.contains('hide'+lang);

function cardHtml(sl, i){
  const {channel} = sl.video;
  return `
<section class="card" data-i="${i}">
  <div class="stage">
    <div class="sub en" id="en${i}"></div>
    <div class="vid"><div class="ph">Loading video…</div><div class="tap"></div></div>
    <div class="soundHint">🔇 Tap for sound</div>
    <input class="seek" id="g${i}" type="range" min="0" max="${sl.e-sl.s-0.5}" step="0.1" value="0" aria-label="Seek">
    <div class="sub et" id="et${i}"></div>
    <div class="controls">
      <a class="channel" href="https://www.youtube.com/channel/${channel.id}" target="_blank" rel="noopener" aria-label="${channel.handle} on YouTube"><img class="logo" src="${channel.logo}" onerror="this.onerror=null;this.src='${channel.logoFallback}'" alt=""><span class="handle">${channel.handle}</span></a>
      <div class="captions">
        <div class="menu">
          <button class="lang" data-lang="En" aria-label="English captions" aria-pressed="${pressed('En')}"><span class="round">${langIcon('EN')}</span></button>
          <button class="lang" data-lang="Et" aria-label="Estonian captions" aria-pressed="${pressed('Et')}"><span class="round">${langIcon('ET')}</span></button>
        </div>
        <button class="captionsToggle" aria-label="Captions" aria-expanded="${captionsOpen()}"><span class="round">${langIcon('CC')}</span></button>
      </div>
    </div>
  </div>
</section>`;
}

function appendCards(added){
  if (!slices.length){ feed.className = ''; feed.replaceChildren(); }
  const first = slices.length;
  slices.push(...added);
  feed.insertAdjacentHTML('beforeend', added.map((sl,k)=>cardHtml(sl, first+k)).join(''));
  for (const card of [...feed.querySelectorAll('.card')].slice(first)){ cards.push(card); io.observe(card); }
  assignSlots();
}

async function loadAhead(){
  if (loading) return;
  loading = true;
  while (nextVideo<videos.length && slices.length-active <= CARDS_AHEAD){
    try {
      appendCards(await loadSlices(videos[nextVideo]));
      nextVideo++;
    } catch (err){
      console.error(err);
      if (!slices.length) showError(err);
      if (err.retryable===false) nextVideo++;
      else await new Promise(done=>setTimeout(done, RETRY_MS));
    }
  }
  loading = false;
}

const PLAYING = 1, PAUSED = 2, BUFFERING = 3, ENDED = 0;
const PLAYER_COUNT = 3;
const slots = [];
let active = 0, apiReady = false, soundOn = true, userPaused = false;
const textAt = (cues, t) => { const c = cues.findLast(c=>c.s<=t); return c && t<c.e+0.4 ? c.text : ''; };

const currentSlot = () => slots.find(slot=>slot.index===active);
const isLive = i => cards[i].classList.contains('live');
const setLive = (i, live) => cards[i].classList.toggle('live', live);
const isNearStart = slot => Math.abs(slot.player.getCurrentTime()-slices[slot.index].s) < 1.5;

function createSlot(index){
  const screen = Object.assign(document.createElement('div'), {className:'screen', innerHTML:'<div class="stage"><div class="vid"></div></div>'});
  const slot = {index, screen, player:null, videoId:null, ready:false, hasPlayed:false, unlocked:false, audible:false};
  slots.push(slot);
  feed.append(screen);
  createPlayer(slot);
}

function createPlayer(slot, wait=5000){
  const mount = document.createElement('div');
  slot.screen.querySelector('.vid').replaceChildren(mount);
  const {s, video} = slices[slot.index];
  const vars = {start:Math.floor(s), playsinline:1, controls:0, disablekb:1, fs:0, rel:0, iv_load_policy:3, cc_load_policy:0};
  if (location.protocol.startsWith('http')) vars.origin = location.origin;
  slot.videoId = video.id;
  const created = slot.player = new YT.Player(mount, {videoId:video.id, playerVars:vars, events:{
    onReady: () => { if (slot.player!==created) return; slot.ready = true; startSlot(slot); },
    onStateChange: e => { if (slot.player===created) onState(slot, e.data); },
    onAutoplayBlocked: () => { if (slot.player===created && slot.index===active) recoverSound(); }
  }});
  setTimeout(() => { if (slot.player===created && !slot.ready) createPlayer(slot, wait*2); }, wait);
}

function assignSlots(){
  if (!apiReady) return;
  const wanted = [active, active+1, active-1].filter(i=>slices[i]);
  for (const i of wanted){
    if (slots.some(slot=>slot.index===i)) continue;
    const spare = slots.find(slot=>!wanted.includes(slot.index));
    if (spare) moveSlot(spare, i);
    else if (slots.length<PLAYER_COUNT) createSlot(i);
  }
  placeScreens();
}

function moveSlot(slot, i){
  setLive(slot.index, false);
  slot.index = i;
  if (slot.ready && i!==active) preload(slot);
}

// iOS does not load muted video off screen, so a neighbor waits hidden behind the active screen until it is live.
function placeScreens(){
  for (const {index, screen} of slots){
    const waiting = index!==active && !isLive(index);
    screen.classList.toggle('waiting', waiting);
    screen.style.setProperty('--row', waiting ? active : index);
  }
}

function startSlot(slot){ slot.index===active ? showActive() : preload(slot); }

function seekSlot(slot, t){
  const {video} = slices[slot.index];
  if (slot.videoId===video.id) return slot.player.seekTo(t, !dragging);
  slot.videoId = video.id;
  slot.player.loadVideoById(video.id, t);
}

function preload(slot){
  slot.player.mute();
  seekSlot(slot, slices[slot.index].s);
  slot.player.playVideo();
}

function holdPreloaded(slot){
  if (slot.player.getPlayerState()!==PLAYING) return;
  if (!isLive(slot.index) && !isNearStart(slot)) return;
  slot.player.pauseVideo();
  setLive(slot.index, true);
  placeScreens();
}

function unlockNeighbors(){
  for (const slot of slots){
    if (!slot.ready || slot.unlocked || slot.index===active) continue;
    slot.unlocked = true;
    slot.player.unMute();
    slot.player.mute();
    slot.player.playVideo();
  }
}

function recoverSound(){
  const blocked = currentSlot();
  blocked.audible = false;
  const audible = slots.find(slot=>slot.audible);
  if (!soundOn || !audible) return playMuted();
  for (const slot of [blocked, audible]) setLive(slot.index, false);
  [blocked.index, audible.index] = [audible.index, blocked.index];
  placeScreens();
  preload(blocked);
  showActive();
}

function onState(slot, state){
  if (state===PLAYING) slot.hasPlayed = true;
  if (slot.index!==active) return;
  if (state===ENDED) restart();
  if (state===PLAYING) setPaused(false);
}

function showActive(){
  const slot = currentSlot();
  if (!slot?.ready) return;
  if (slot.videoId===slices[active].video.id && isNearStart(slot)) playActive();
  else restart();
}

function applySound(){
  document.body.classList.toggle('muted', !soundOn);
  const slot = currentSlot();
  if (slot?.ready) soundOn ? slot.player.unMute() : slot.player.mute();
}

function setPaused(paused){
  userPaused = paused;
  cards[active].classList.toggle('paused', paused);
}

function playMuted(){
  soundOn = false;
  applySound();
  currentSlot().player.playVideo();
}

function isStalled({player, hasPlayed}){
  const state = player.getPlayerState();
  return hasPlayed ? state===PAUSED : ![PLAYING,BUFFERING].includes(state);
}

let watchdog;
function playActive(){
  const slot = currentSlot();
  if (!slot?.ready) return;
  setPaused(false);
  applySound();
  slot.player.playVideo();
  clearTimeout(watchdog);
  watchdog = setTimeout(()=>{
    if (!userPaused && soundOn && isStalled(slot)) recoverSound();
  },1500);
}

function restart(){ seekWithinPart(slices[active].s); playActive(); }

function togglePlay(){
  const slot = currentSlot();
  if (!slot?.ready) return;
  if (userPaused) return playActive();
  setPaused(true);
  slot.player.pauseVideo();
}

function enableSound(){
  if (soundOn) return false;
  soundOn = true;
  playActive();
  return true;
}

function setCaptionsOpen(open){
  document.body.classList.toggle('captionsOpen', open);
  document.querySelectorAll('.captionsToggle').forEach(x=>x.setAttribute('aria-expanded', open));
}

function toggleLanguage(lang){
  const hidden = document.body.classList.toggle('hide'+lang);
  document.querySelectorAll(`[data-lang=${lang}]`).forEach(x=>x.setAttribute('aria-pressed', !hidden));
}

function clearCard(i){
  cards[i].classList.remove('paused');
  for (const lang of ['et','en']) document.getElementById(lang+i).textContent = '';
  const bar = document.getElementById('g'+i);
  bar.value = 0;
  bar.style.removeProperty('--p');
}

function activate(i){
  const left = currentSlot();
  if (left?.ready) isLive(active) ? left.player.pauseVideo() : preload(left);
  clearCard(active);
  clearTimeout(watchdog);
  active = i; seekTarget = null; dragging = false;
  setPaused(false);
  setCaptionsOpen(false);
  assignSlots();
  loadAhead();
  showActive();
}

window.onYouTubeIframeAPIReady = () => { apiReady = true; assignSlots(); };

const io = new IntersectionObserver(es=>{
  for (const e of es) if (e.isIntersecting && +e.target.dataset.i!==active) activate(+e.target.dataset.i);
},{root:feed, threshold:0.6});

let dragging = false, seekTarget = null, seekDeadline = 0;

function showProgress(t){
  const bar = document.getElementById('g'+active), offset = t-slices[active].s;
  bar.value = offset;
  bar.style.setProperty('--p', bar.value/bar.max);
}

function seekWithinPart(t){
  const slot = currentSlot();
  if (!slot?.ready) return;
  const sl = slices[active];
  seekTarget = Math.max(sl.s, Math.min(sl.e-0.5, t));
  seekDeadline = Date.now()+3000;
  seekSlot(slot, seekTarget);
  showProgress(seekTarget);
}

feed.addEventListener('pointerdown', ev=>{ if (ev.target.classList.contains('seek')) dragging = true; });
for (const type of ['pointerup','pointercancel']) document.addEventListener(type, ()=>{
  if (!dragging) return;
  dragging = false;
  if (seekTarget!==null) seekWithinPart(seekTarget);
});
feed.addEventListener('input', ev=>seekWithinPart(slices[active].s + +ev.target.value));

setInterval(()=>{
  for (const slot of slots) if (slot.ready && slot.index!==active) holdPreloaded(slot);
  const slot = currentSlot();
  if (!slot?.ready) return;
  const {player} = slot;
  const sl = slices[active], now = player.getCurrentTime(), playing = player.getPlayerState()===PLAYING;
  if (!dragging && (Math.abs(now-seekTarget)<1 || Date.now()>seekDeadline)) seekTarget = null;
  const t = seekTarget ?? now;
  if (seekTarget===null && playing) t >= sl.e ? restart() : setLive(active, true);
  if (playing && soundOn && !player.isMuted()) slot.audible = true;
  if (!dragging) showProgress(t);
  for (const [lang, cues] of Object.entries(sl.subs)){
    const el = document.getElementById(lang+active), text = textAt(cues, t);
    if (el.textContent !== text) el.textContent = text;
  }
},150);

feed.addEventListener('click', ev=>{
  if (ev.target.closest('a')){
    if (!userPaused) togglePlay();
    return;
  }
  unlockNeighbors();
  const justUnmuted = enableSound();
  const language = ev.target.closest('.lang');
  if (language) toggleLanguage(language.dataset.lang);
  else if (ev.target.closest('.captionsToggle')) setCaptionsOpen(!captionsOpen());
  else if (captionsOpen()) setCaptionsOpen(false);
  else if (ev.target.classList.contains('tap') && !justUnmuted) togglePlay();
});

document.addEventListener('keydown', ev=>{
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
  const step = {ArrowDown:1, ArrowUp:-1}[ev.key];
  const space = ev.key===' ' && !ev.target.closest('button');
  const jump = {ArrowRight:5, ArrowLeft:-5}[ev.key];
  if (!step && !space && !jump) return;
  ev.preventDefault();
  const justUnmuted = enableSound();
  if (step) cards[active+step]?.scrollIntoView();
  else if (jump) seekWithinPart((seekTarget ?? currentSlot()?.player.getCurrentTime?.() ?? 0) + jump);
  else if (!justUnmuted && !ev.repeat) togglePlay();
});

const tag = document.createElement('script');
tag.src = 'https://www.youtube.com/iframe_api';
document.body.appendChild(tag);

loadAhead();
