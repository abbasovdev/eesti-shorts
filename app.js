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
const CARDS_AHEAD = 3, PLAYERS_KEPT_EACH_SIDE = 2, RETRY_MS = 5000;
const slices = [], cards = [];
let nextVideo = 0, loading = false;

const icon = (name, body) => `<svg class="${name}" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
const langIcon = code => icon('cc', `<rect x="2" y="4" width="20" height="16" rx="3"/><text x="12" y="15.2" text-anchor="middle">${code}</text>`);

const pressed = lang => !document.body.classList.contains('hide'+lang);

function cardHtml(sl, i){
  const {channel} = sl.video;
  return `
<section class="card" data-i="${i}">
  <div class="stage">
    <div class="sub en" id="en${i}"></div>
    <div class="vid"><div class="ph" id="p${i}">Loading video…</div><div class="tap"></div></div>
    <div class="soundHint">🔇 Tap for sound</div>
    <input class="seek" id="g${i}" type="range" min="0" max="${sl.e-sl.s-0.5}" step="0.1" value="0" aria-label="Seek">
    <div class="sub et" id="et${i}"></div>
  </div>
  <div class="bar">
    <a class="act channel" href="https://www.youtube.com/channel/${channel.id}?sub_confirmation=1" target="_blank" rel="noopener" aria-label="Subscribe to ${channel.handle} on YouTube"><img class="logo" src="${channel.logo}" onerror="this.onerror=null;this.src='${channel.logoFallback}'" alt=""><span class="handle">${channel.handle}</span></a>
    <button class="act" data-lang="En" aria-pressed="${pressed('En')}"><span class="round">${langIcon('EN')}</span><span>English</span></button>
    <button class="act" data-lang="Et" aria-pressed="${pressed('Et')}"><span class="round">${langIcon('ET')}</span><span>Estonian</span></button>
  </div>
</section>`;
}

function appendCards(added){
  if (!slices.length){ feed.className = ''; feed.textContent = ''; }
  const first = slices.length;
  slices.push(...added);
  feed.insertAdjacentHTML('beforeend', added.map((sl,k)=>cardHtml(sl, first+k)).join(''));
  for (const card of [...feed.children].slice(first)){ cards.push(card); io.observe(card); }
  makePlayer(active); makePlayer(active+1);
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

const PLAYING = 1, BUFFERING = 3, ENDED = 0;
const players = {}, ready = {};
let active = 0, apiReady = false, soundOn = true, userPaused = false;
const textAt = (cues, t) => { const c = cues.findLast(c=>c.s<=t); return c && t<c.e+0.4 ? c.text : ''; };

function closePlayer(i){
  const player = players[i];
  delete players[i];
  delete ready[i];
  const slot = Object.assign(document.createElement('div'), {className:'ph', id:'p'+i, textContent:'Loading video…'});
  document.getElementById('p'+i).replaceWith(slot);
  player.destroy();
  for (const lang of ['et','en']) document.getElementById(lang+i).textContent = '';
  const bar = document.getElementById('g'+i);
  bar.value = 0;
  bar.style.removeProperty('--p');
}

function closeFarPlayers(){
  for (const i of Object.keys(players).map(Number)) if (Math.abs(i-active) > PLAYERS_KEPT_EACH_SIDE) closePlayer(i);
}

function makePlayer(i, wait=5000){
  if (players[i] || !apiReady || !slices[i]) return;
  const vars = {start:Math.floor(slices[i].s), playsinline:1, controls:0, disablekb:1, fs:0, rel:0, iv_load_policy:3, cc_load_policy:0};
  if (location.protocol.startsWith('http')) vars.origin = location.origin;
  const isCurrent = () => players[i]===player;
  const player = players[i] = new YT.Player('p'+i, {videoId:slices[i].video.id, playerVars:vars, events:{
    onReady: () => { if (!isCurrent()) return; ready[i] = true; i===active ? playActive() : preload(i); },
    onStateChange: e => { if (isCurrent()) onState(i, e.data); },
    onAutoplayBlocked: () => { if (isCurrent() && i===active) playMuted(); }
  }});
  setTimeout(() => { if (isCurrent() && !ready[i]){ closePlayer(i); makePlayer(i, wait*2); } }, wait);
}

function preload(i){ players[i].mute(); players[i].playVideo(); }

function onState(i, state){
  if (i!==active){ if (state===PLAYING) players[i].pauseVideo(); return; }
  if (state===ENDED) restart();
  if (state===PLAYING) setPaused(false);
}

function applySound(){
  document.body.classList.toggle('muted', !soundOn);
  if (ready[active]) soundOn ? players[active].unMute() : players[active].mute();
}

function setPaused(paused){
  userPaused = paused;
  cards[active].classList.toggle('paused', paused);
}

function playMuted(){
  soundOn = false;
  applySound();
  players[active].playVideo();
}

let watchdog;
function playActive(){
  if (!ready[active]) return;
  setPaused(false);
  applySound();
  players[active].playVideo();
  clearTimeout(watchdog);
  watchdog = setTimeout(()=>{
    if (!userPaused && soundOn && ![PLAYING,BUFFERING].includes(players[active].getPlayerState())) playMuted();
  },1500);
}

function restart(){ seekTarget = null; players[active].seekTo(slices[active].s, true); playActive(); }

function togglePlay(){
  if (!ready[active]) return;
  if (userPaused) return playActive();
  setPaused(true);
  players[active].pauseVideo();
}

function enableSound(){
  if (soundOn) return false;
  soundOn = true;
  playActive();
  return true;
}

function activate(i){
  if (ready[active]) players[active].pauseVideo();
  setPaused(false);
  clearTimeout(watchdog);
  active = i; seekTarget = null; dragging = false;
  closeFarPlayers();
  makePlayer(i); makePlayer(i+1);
  loadAhead();
  if (ready[i]) restart();
}

window.onYouTubeIframeAPIReady = () => { apiReady = true; makePlayer(active); makePlayer(active+1); };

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
  if (!ready[active]) return;
  const sl = slices[active];
  seekTarget = Math.max(sl.s, Math.min(sl.e-0.5, t));
  seekDeadline = Date.now()+3000;
  players[active].seekTo(seekTarget, !dragging);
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
  const p = players[active]; if (!p || !p.getCurrentTime) return;
  const sl = slices[active], now = p.getCurrentTime();
  if (!dragging && (Math.abs(now-seekTarget)<1 || Date.now()>seekDeadline)) seekTarget = null;
  const t = seekTarget ?? now;
  if (seekTarget===null && t >= sl.e && p.getPlayerState()===PLAYING) restart();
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
  const b = ev.target.closest('button');
  const justUnmuted = enableSound();
  if (!b){
    if (ev.target.classList.contains('tap') && !justUnmuted) togglePlay();
    return;
  }
  const lang = b.dataset.lang;
  const hidden = document.body.classList.toggle('hide'+lang);
  document.querySelectorAll(`[data-lang=${lang}]`).forEach(x=>x.setAttribute('aria-pressed', !hidden));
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
  else if (jump) seekWithinPart((seekTarget ?? players[active]?.getCurrentTime?.() ?? 0) + jump);
  else if (!justUnmuted && !ev.repeat) togglePlay();
});

const tag = document.createElement('script');
tag.src = 'https://www.youtube.com/iframe_api';
document.body.appendChild(tag);

loadAhead();
