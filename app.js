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
  return {s:toSec(start), e:toSec(end), words:text.split(/\s+/).filter(Boolean), pairs:[]};
});

async function loadSubtitles(videoId, lang){
  const path = `subtitles/${videoId}/${lang}.srt`;
  return parseSrt(path, await (await load(path)).text());
}

async function loadWordPairs(videoId){
  try {
    return await (await load(`subtitles/${videoId}/words.json`)).json();
  } catch (err){
    if (err.retryable!==false) throw err;
    return [];
  }
}

async function loadSlices(video){
  const [et, en, pairs] = await Promise.all([loadSubtitles(video.id, 'et'), loadSubtitles(video.id, 'en'), loadWordPairs(video.id)]);
  et.forEach((cue, i)=>{ cue.pairs = pairs[i] ?? []; });
  return sentenceParts(et, sliceSeconds).map(({s, e})=>({video, subs:{et, en}, s, e}));
}

const endsSentence = (cue, next) => /[.?!…]["”»)]*$/.test(cue.words.at(-1)) && !/^\p{Ll}/u.test(next.words[0]);

function cutAfter(cues, first, target){
  const start = cues[first].s, length = i => cues[i].e-start;
  const boundaries = cues.slice(first, -1).map((_, k)=>first+k);
  const closest = list => list.reduce((best, i)=>Math.abs(length(i)-target) < Math.abs(length(best)-target) ? i : best);
  for (const [min, max] of [[0.5, 1.5], [0.25, 2]]){
    const ends = boundaries.filter(i=>endsSentence(cues[i], cues[i+1]) && length(i)>=target*min && length(i)<=target*max);
    if (ends.length) return closest(ends);
  }
  const pauses = boundaries.filter(i=>length(i)>=target*0.75 && length(i)<=target*1.25);
  if (pauses.length) return pauses.reduce((best, i)=>cues[i+1].s-cues[i].e > cues[best+1].s-cues[best].e ? i : best);
  return closest(boundaries);
}

function sentenceParts(cues, target){
  const parts = [];
  for (let first = 0; first < cues.length;){
    const last = cues.at(-1).e-cues[first].s < target*1.5 ? cues.length-1 : cutAfter(cues, first, target);
    parts.push({s:cues[first].s, e:cues[last].e});
    first = last+1;
  }
  return parts;
}

function showError(err){
  feed.className = 'ph';
  feed.textContent = `Could not load: ${err.message}`;
}

const {sliceSeconds, channels, videos} = await load('config.json').then(res=>res.json()).catch(err=>{ showError(err); throw err; });
const CARDS_AHEAD = 3, RETRY_MS = 5000, SEEK_TIMEOUT_MS = 3000;
const slices = [], cards = [];
const playable = [...videos], unseen = {};
let queue = [], lastChannel = null, loading = false;

const icon = (name, body) => `<svg class="${name}" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
const langIcon = code => icon('cc', `<rect x="2" y="4" width="20" height="16" rx="3"/><text x="12" y="15.2" text-anchor="middle">${code}</text>`);

const captionsOpen = () => document.body.classList.contains('captionsOpen');
const pressed = lang => !document.body.classList.contains('hide'+lang);

function cardHtml(sl, i){
  const handle = sl.video.channel, channel = channels[handle];
  return `
<section class="card" data-i="${i}">
  <div class="stage">
    <div class="sub en" id="en${i}"></div>
    <div class="vid"><div class="ph">Loading video…</div><div class="tap"></div></div>
    <div class="soundHint">🔇 Tap for sound</div>
    <input class="seek" id="g${i}" type="range" min="0" max="${sl.e-sl.s-0.5}" step="0.1" value="0" aria-label="Seek">
    <div class="sub et" id="et${i}"></div>
    <div class="controls">
      <a class="channel" href="https://www.youtube.com/channel/${channel.id}" target="_blank" rel="noopener" aria-label="${handle} on YouTube"><img class="logo" src="${channel.logo}" onerror="this.onerror=null;this.src='${channel.logoFallback}'" alt=""><span class="handle">${handle}</span></a>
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

const screen = Object.assign(document.createElement('div'), {className:'screen', innerHTML:'<div class="stage"><div class="vid"></div></div>'});

function appendCards(added){
  if (!slices.length){ feed.className = ''; feed.replaceChildren(screen); }
  const first = slices.length;
  slices.push(...added);
  feed.insertAdjacentHTML('beforeend', added.map((sl,k)=>cardHtml(sl, first+k)).join(''));
  for (const card of [...feed.querySelectorAll('.card')].slice(first)){ cards.push(card); io.observe(card); }
  if (!player) makePlayer();
}

function shuffle(items){
  const shuffled = [...items];
  for (let i=shuffled.length-1; i>0; i--){
    const j = Math.floor(Math.random()*(i+1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

function nextVideo(){
  if (!queue.length) queue = shuffle(playable);
  const otherChannel = queue.findIndex(video=>video.channel!==lastChannel);
  const [video] = queue.splice(Math.max(otherChannel, 0), 1);
  lastChannel = video.channel;
  return video;
}

async function nextSlice(video){
  if (!unseen[video.id]?.length) unseen[video.id] = shuffle(await loadSlices(video));
  return unseen[video.id].pop();
}

async function loadAhead(){
  if (loading) return;
  loading = true;
  while (playable.length && slices.length-active <= CARDS_AHEAD){
    const video = nextVideo();
    try {
      appendCards([await nextSlice(video)]);
    } catch (err){
      console.error(err);
      if (!slices.length) showError(err);
      if (err.retryable===false) playable.splice(playable.indexOf(video), 1);
      else await new Promise(done=>setTimeout(done, RETRY_MS));
    }
  }
  loading = false;
}

const PLAYING = 1, PAUSED = 2, BUFFERING = 3, ENDED = 0;
let player, playerVideoId, ready = false, hasPlayed = false;
let active = 0, apiReady = false, soundOn = true, userPaused = false, captionFrozen = false;
const cueAt = (cues, t) => { const c = cues.findLast(c=>c.s<=t); return c && t<c.e+0.4 ? c : null; };

function makePlayer(wait=5000){
  if (!apiReady || !slices.length) return;
  const slot = document.createElement('div');
  screen.querySelector('.vid').replaceChildren(slot);
  const {s, video} = slices[active];
  const vars = {start:Math.floor(s), playsinline:1, controls:0, disablekb:1, fs:0, rel:0, iv_load_policy:3, cc_load_policy:0};
  if (location.protocol.startsWith('http')) vars.origin = location.origin;
  playerVideoId = video.id;
  const created = player = new YT.Player(slot, {videoId:video.id, playerVars:vars, events:{
    onReady: () => { if (player!==created) return; ready = true; showActive(); },
    onStateChange: e => { if (player===created) onState(e.data); },
    onAutoplayBlocked: () => { if (player===created) playMuted(); }
  }});
  setTimeout(() => { if (player===created && !ready) makePlayer(wait*2); }, wait);
}

function onState(state){
  if (state===ENDED) restart();
  if (state===PLAYING){ hasPlayed = true; setPaused(false); }
}

function showActive(){
  const {s, video} = slices[active];
  if (playerVideoId===video.id) return restart();
  playerVideoId = video.id;
  seekTarget = s;
  seekDeadline = Date.now()+SEEK_TIMEOUT_MS;
  player.loadVideoById(video.id, s);
  playActive();
}

function applySound(){
  document.body.classList.toggle('muted', !soundOn);
  if (ready) soundOn ? player.unMute() : player.mute();
}

const shownCues = new WeakMap();

function showCue(el, cue){
  if (shownCues.get(el)===cue) return;
  shownCues.set(el, cue);
  const words = (cue?.words ?? []).map((word, i)=>{
    const span = Object.assign(document.createElement('span'), {className:'word', textContent:word});
    span.dataset.i = i;
    return span;
  });
  el.replaceChildren(...words.flatMap((span, i)=>i ? [' ', span] : [span]));
}

function highlightWord(word){
  const et = word.closest('.et'), en = et.closest('.stage').querySelector('.en'), i = +word.dataset.i;
  const pairs = (shownCues.get(et)?.pairs ?? []).filter(([first, last])=>first<=i && i<=last);
  const inRange = (el, from, to) => [...el.querySelectorAll('.word')].slice(from, to+1);
  clearHighlight();
  for (const span of [word, ...pairs.flatMap(([a,b,c,d])=>[...inRange(et,a,b), ...inRange(en,c,d)])]) span.classList.add('on');
}

function clearHighlight(){
  document.querySelectorAll('.word.on').forEach(span=>span.classList.remove('on'));
}

function unfreezeCaption(){
  captionFrozen = false;
  clearHighlight();
}

function setPaused(paused){
  if (!paused) unfreezeCaption();
  userPaused = paused;
  cards[active].classList.toggle('paused', paused);
}

function playMuted(){
  soundOn = false;
  applySound();
  player.playVideo();
}

const isStalled = state => hasPlayed ? state===PAUSED : ![PLAYING,BUFFERING].includes(state);

let watchdog;
function playActive(){
  if (!ready) return;
  setPaused(false);
  applySound();
  player.playVideo();
  clearTimeout(watchdog);
  watchdog = setTimeout(()=>{
    if (!userPaused && soundOn && isStalled(player.getPlayerState())) playMuted();
  },1500);
}

function restart(){ seekWithinPart(slices[active].s); playActive(); }

function togglePlay(){
  if (!ready) return;
  if (userPaused) return playActive();
  setPaused(true);
  player.pauseVideo();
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
  cards[i].classList.remove('live', 'paused');
  for (const lang of ['et','en']) showCue(document.getElementById(lang+i), null);
  const bar = document.getElementById('g'+i);
  bar.value = 0;
  bar.style.removeProperty('--p');
}

function activate(i){
  clearCard(active);
  clearTimeout(watchdog);
  active = i; seekTarget = null; dragging = false;
  setPaused(false);
  setCaptionsOpen(false);
  feed.style.setProperty('--active', i);
  loadAhead();
  if (ready) showActive();
}

window.onYouTubeIframeAPIReady = () => { apiReady = true; makePlayer(); };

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
  if (!ready) return;
  const sl = slices[active];
  unfreezeCaption();
  seekTarget = Math.max(sl.s, Math.min(sl.e-0.5, t));
  seekDeadline = Date.now()+SEEK_TIMEOUT_MS;
  player.seekTo(seekTarget, !dragging);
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
  if (!ready) return;
  const sl = slices[active], now = player.getCurrentTime(), playing = player.getPlayerState()===PLAYING;
  if (!dragging && (Math.abs(now-seekTarget)<1 || Date.now()>seekDeadline)) seekTarget = null;
  const t = seekTarget ?? now;
  if (seekTarget===null && playing) t >= sl.e ? restart() : cards[active].classList.add('live');
  if (!dragging) showProgress(t);
  if (!captionFrozen) for (const [lang, cues] of Object.entries(sl.subs)){
    showCue(document.getElementById(lang+active), cueAt(cues, t));
  }
},150);

feed.addEventListener('click', ev=>{
  if (ev.target.closest('a')){
    if (!userPaused) togglePlay();
    return;
  }
  const justUnmuted = enableSound();
  const language = ev.target.closest('.lang');
  if (language) toggleLanguage(language.dataset.lang);
  else if (ev.target.closest('.captionsToggle')) setCaptionsOpen(!captionsOpen());
  else if (captionsOpen()) setCaptionsOpen(false);
  else if (ev.target.matches('.et .word')){
    if (!userPaused && !justUnmuted) togglePlay();
    highlightWord(ev.target);
    captionFrozen = userPaused;
  }
  else if (ev.target.classList.contains('tap') && !justUnmuted) togglePlay();
});

feed.addEventListener('pointerover', ev=>{
  if (ev.pointerType==='mouse' && ev.target.matches('.et .word')) highlightWord(ev.target);
});
feed.addEventListener('pointerout', ev=>{
  if (!userPaused && ev.target.matches('.et .word')) clearHighlight();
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
  else if (jump) seekWithinPart((seekTarget ?? (ready ? player.getCurrentTime() : 0)) + jump);
  else if (!justUnmuted && !ev.repeat) togglePlay();
});

const tag = document.createElement('script');
tag.src = 'https://www.youtube.com/iframe_api';
document.body.appendChild(tag);

loadAhead();
