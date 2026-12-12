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

const LEVEL_SECONDS = [10, 20, 30, 60, 90];
const saved = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const save = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} };
let level = LEVEL_SECONDS[saved('level', 1)-1] ? saved('level', 1) : 1, generation = 0;

async function loadSlices(video){
  const [et, en, pairs, clips] = await Promise.all([
    loadSubtitles(video.id, 'et'), loadSubtitles(video.id, 'en'), loadWordPairs(video.id),
    load(`subtitles/${video.id}/clips.json`).then(res=>res.json()),
  ]);
  et.forEach((cue, i)=>{ cue.pairs = pairs[i] ?? []; });
  const shown = clips.filter(clip=>clip.shown && clip.seconds===LEVEL_SECONDS[level-1]);
  if (!shown.length) throw Object.assign(new Error(`${video.id}: no clips at your level`), {retryable:false});
  return shown.map(({s, e, quiz})=>({video, subs:{et, en}, s, e, quiz:quiz && quizFor(quiz, video, et, en)}));
}

const quizFor = (quiz, video, et, en) => ({...quiz, key:`${video.id}/${quiz.cue}/${quiz.question}`,
  et:et[quiz.cue]?.words.join(' ') ?? '', en:en[quiz.cue]?.words.join(' ') ?? ''});

const DAILY_GOAL = 10, MAX_MISSED = 50;
const today = () => new Date().toLocaleDateString('sv');
const yesterday = () => new Date(Date.now()-864e5).toLocaleDateString('sv');
const stats = {score:0, streak:0, day:today(), correct:0, days:0, goalDay:'', ...saved('stats', {})};
if (stats.day!==today()) Object.assign(stats, {day:today(), correct:0});
let missed = saved('missed', []);
const dailyStreak = () => [today(), yesterday()].includes(stats.goalDay) ? stats.days : 0;

function showError(err){
  feed.className = 'ph';
  feed.textContent = `Could not load: ${err.message}`;
}

const {channels, videos} = await load('config.json').then(res=>res.json()).catch(err=>{ showError(err); throw err; });
const CARDS_AHEAD = 3, RETRY_MS = 5000, SEEK_TIMEOUT_MS = 3000;
const slices = [], cards = [];
const playable = [...videos], unseen = {};
let queue = [], lastChannel = null, loading = false;
const randomGap = () => 2 + Math.floor(Math.random()*2);
let shortsSinceQuiz = 0, quizGap = randomGap();
const isQuiz = i => !slices[i]?.video;

function pickQuiz(){
  if (missed.length && Math.random()<0.5) return {...missed[Math.floor(Math.random()*missed.length)], review:true};
  return slices.slice(-shortsSinceQuiz).reverse().find(sl=>sl.quiz)?.quiz;
}

const icon = (name, body) => `<svg class="${name}" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
const langIcon = code => icon('cc', `<rect x="2" y="4" width="20" height="16" rx="3"/><text x="12" y="15.2" text-anchor="middle">${code}</text>`);

const captionsOpen = () => document.body.classList.contains('captionsOpen');
const levelsOpen = () => document.body.classList.contains('levelsOpen');
const escapeHtml = text => text.replace(/[&<>"']/g, ch=>`&#${ch.charCodeAt(0)};`);

function ringHtml(){
  const progress = Math.min(stats.correct/DAILY_GOAL, 1);
  return `<svg class="ring" viewBox="0 0 36 36" aria-hidden="true"><circle class="track" cx="18" cy="18" r="15"/>${progress ? `<circle class="fill" cx="18" cy="18" r="15" pathLength="100" stroke-dasharray="${progress*100} 100"/>` : ''}</svg>`;
}

const statsHtml = () => `<span class="goal">${ringHtml()}<span class="days">${dailyStreak()}</span></span><span class="score">⭐ ${stats.score}</span>`;
const statsLabel = () => `${stats.correct} of ${DAILY_GOAL} correct today, ${dailyStreak()} day streak, score ${stats.score}`;

const hudHtml = () => `
  <span class="today">${ringHtml()}<span>${Math.min(stats.correct, DAILY_GOAL)}/${DAILY_GOAL} today</span></span>
  <span title="Days in a row">📅 ${dailyStreak()}</span>
  <span title="Correct in a row">🔥 ${stats.streak}</span>
  <span title="Score">⭐ ${stats.score}</span>`;

const QUIZ_TITLES = {meaning:'What does this mean?', reverse:'How do you say this in Estonian?', gap:'Fill the gap'};

function quizHtml({quiz}, i){
  const question = escapeHtml(quiz.question).replace('___', '<span class="blank"></span>');
  const choices = shuffle([quiz.answer, ...quiz.wrong]);
  return `
<section class="card quizCard" data-i="${i}">
  <div class="quiz">
    <div class="hud">${hudHtml()}</div>
    <div class="ask">
      <p class="kind">${quiz.review ? 'Review · ' : ''}${QUIZ_TITLES[quiz.type]}</p>
      <p class="question ${quiz.type==='reverse' ? 'inEn' : 'inEt'}">${question}</p>
    </div>
    <div class="choices">${choices.map(choice=>`<button class="choice" data-correct="${choice===quiz.answer}">${escapeHtml(choice)}</button>`).join('')}</div>
    <div class="feedback" aria-live="polite"></div>
    <p class="next">Swipe up for the next short</p>
  </div>
</section>`;
}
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
      <div class="stats" role="img" aria-label="${statsLabel()}">${statsHtml()}</div>
      <div class="levels">
        <div class="menu">
          ${[5, 4, 3, 2, 1].map(n=>`<button class="level" data-level="${n}" aria-label="Level ${n}, about ${LEVEL_SECONDS[n-1]} second shorts" aria-pressed="${n===level}"><span class="round">${n}</span></button>`).join('')}
        </div>
        <button class="levelsToggle" aria-label="Level ${level}" aria-expanded="${levelsOpen()}"><span class="round">L${level}</span></button>
      </div>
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
  feed.insertAdjacentHTML('beforeend', added.map((sl,k)=>(sl.quiz && !sl.video ? quizHtml : cardHtml)(sl, first+k)).join(''));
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
    const started = generation;
    try {
      const slice = await nextSlice(video);
      if (started!==generation) continue;
      appendCards([slice]);
      const quiz = ++shortsSinceQuiz>=quizGap && pickQuiz();
      if (quiz){ appendCards([{quiz}]); shortsSinceQuiz = 0; quizGap = randomGap(); }
    } catch (err){
      console.error(err);
      if (started!==generation) continue;
      if (err.retryable===false) playable.splice(playable.indexOf(video), 1);
      if (!slices.length && (err.retryable!==false || !playable.length)) showError(err);
      if (err.retryable!==false) await new Promise(done=>setTimeout(done, RETRY_MS));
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
  const {s, video} = slices.slice(0, active+1).findLast(sl=>sl.video);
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
  if (isQuiz(active)) return player.pauseVideo();
  if (state===ENDED) restart();
  if (state===PLAYING){ hasPlayed = true; setPaused(false); }
}

function showActive(){
  document.body.classList.toggle('quizActive', isQuiz(active));
  if (isQuiz(active)) return player.pauseVideo();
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
  if (!ready || isQuiz(active)) return;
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
  if (!ready || isQuiz(active)) return;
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

function setLevelsOpen(open){
  document.body.classList.toggle('levelsOpen', open);
  document.querySelectorAll('.levelsToggle').forEach(x=>x.setAttribute('aria-expanded', open));
}

function setLevel(n){
  setLevelsOpen(false);
  if (n===level) return;
  level = n;
  save('level', n);
  document.querySelectorAll('.level').forEach(x=>x.setAttribute('aria-pressed', +x.dataset.level===n));
  document.querySelectorAll('.levelsToggle').forEach(x=>{
    x.setAttribute('aria-label', `Level ${n}`);
    x.querySelector('.round').textContent = `L${n}`;
  });
  for (const card of cards.splice(active+1)){ io.unobserve(card); card.remove(); }
  slices.splice(active+1);
  for (const id in unseen) delete unseen[id];
  shortsSinceQuiz = 0;
  playable.splice(0, playable.length, ...videos);
  queue = [];
  generation++;
  loadAhead();
}

function answer(choice){
  const card = choice.closest('.quizCard'), {quiz} = slices[+card.dataset.i];
  if (card.classList.contains('answered')) return;
  card.classList.add('answered');
  const right = choice.dataset.correct==='true';
  for (const button of card.querySelectorAll('.choice')){
    button.disabled = true;
    button.classList.toggle('right', button.dataset.correct==='true');
  }
  if (!right) choice.classList.add('wrong');
  const reachedGoal = right ? scoreRight(quiz) : scoreWrong(quiz);
  const feedback = card.querySelector('.feedback');
  feedback.innerHTML = right
    ? `<p class="points">+${reachedGoal.points}</p><p>${stats.streak>1 ? `🔥 ${stats.streak} in a row` : 'Correct!'}${reachedGoal.goal ? ' · Daily goal reached!' : ''}</p>`
    : `<p>Not quite. It was <b>${escapeHtml(quiz.answer)}</b>.</p><p class="sentence inEt">${escapeHtml(quiz.et)}</p><p class="sentence inEn">${escapeHtml(quiz.en)}</p>`;
  if (right && (reachedGoal.goal || stats.streak%5===0)) celebrate(card);
  refreshStats();
}

function scoreRight(quiz){
  stats.streak++;
  const points = 10 + 5*Math.min(stats.streak-1, 4);
  stats.score += points;
  stats.correct++;
  const goal = stats.correct===DAILY_GOAL;
  if (goal){
    stats.days = stats.goalDay===yesterday() ? stats.days+1 : stats.goalDay===today() ? stats.days : 1;
    stats.goalDay = today();
  }
  missed = missed.filter(item=>item.key!==quiz.key);
  save('stats', stats);
  save('missed', missed);
  return {points, goal};
}

function scoreWrong(quiz){
  stats.streak = 0;
  const {review, ...item} = quiz;
  missed = [item, ...missed.filter(other=>other.key!==quiz.key)].slice(0, MAX_MISSED);
  save('stats', stats);
  save('missed', missed);
  return {};
}

function refreshStats(){
  document.querySelectorAll('.stats').forEach(el=>{ el.innerHTML = statsHtml(); el.setAttribute('aria-label', statsLabel()); });
  document.querySelectorAll('.hud').forEach(el=>{ el.innerHTML = hudHtml(); });
}

function celebrate(card){
  const burst = Object.assign(document.createElement('div'), {className:'confetti'});
  burst.innerHTML = Array.from({length:40}, (_, k)=>`<i style="--x:${Math.random()*100}%;--d:${0.6+Math.random()*0.9}s;--r:${Math.random()*720-360}deg;--c:${['#ffd166','#0a5cff','#1f8f4e','#ffffff','#ef476f'][k%5]}"></i>`).join('');
  card.append(burst);
  setTimeout(()=>burst.remove(), 1800);
}

function toggleLanguage(lang){
  const hidden = document.body.classList.toggle('hide'+lang);
  document.querySelectorAll(`[data-lang=${lang}]`).forEach(x=>x.setAttribute('aria-pressed', !hidden));
}

function clearCard(i){
  cards[i].classList.remove('live', 'paused');
  if (isQuiz(i)) return;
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
  setLevelsOpen(false);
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
  if (!ready || isQuiz(active)) return;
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
  if (!ready || isQuiz(active)) return;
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
  const choice = ev.target.closest('.choice');
  if (choice) return answer(choice);
  const justUnmuted = enableSound();
  const language = ev.target.closest('.lang'), levelButton = ev.target.closest('.level');
  if (language) toggleLanguage(language.dataset.lang);
  else if (levelButton) setLevel(+levelButton.dataset.level);
  else if (ev.target.closest('.captionsToggle')){ setLevelsOpen(false); setCaptionsOpen(!captionsOpen()); }
  else if (ev.target.closest('.levelsToggle')){ setCaptionsOpen(false); setLevelsOpen(!levelsOpen()); }
  else if (captionsOpen() || levelsOpen()){ setCaptionsOpen(false); setLevelsOpen(false); }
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
