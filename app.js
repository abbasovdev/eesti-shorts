const feed = document.getElementById('feed');

async function load(path){
  const res = await fetch(path, {cache:'no-cache'});
  if (!res.ok) throw Object.assign(new Error(`${path}: ${res.status} ${res.statusText}`), {retryable:res.status!==404});
  return res;
}

const toWords = text => text.replace(/^>>\s*/,'– ').replace(/\s>>\s*/g,' – ').split(/\s+/).filter(Boolean);
const toSec = t => { const [h,m,r]=t.trim().split(':'); return +h*3600 + +m*60 + parseFloat(r.replace(',','.')); };
const parseSrt = (path, srt) => srt.replace(/\r/g,'').trim().split(/\n\s*\n/).map(block=>{
  const lines = block.trim().split('\n'), timing = lines.findIndex(l=>l.includes('-->'));
  if (timing<0) throw Object.assign(new Error(`${path}: no timing line in "${block.trim()}"`), {retryable:false});
  const [start,end] = lines[timing].split('-->');
  return {s:toSec(start), e:toSec(end), words:toWords(lines.slice(timing+1).join(' ')), pairs:[]};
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

const FREE_SECONDS = 30;
const saved = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const save = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} };
let generation = 0;
const subtitleCache = {};

function videoSubs(id){
  return subtitleCache[id] ??= Promise.all([loadSubtitles(id, 'et'), loadSubtitles(id, 'en'), loadWordPairs(id)])
    .then(([et, en, pairs])=>{ et.forEach((cue, i)=>{ cue.pairs = pairs[i] ?? []; }); return {et, en}; })
    .catch(err=>{ delete subtitleCache[id]; throw err; });
}

async function loadSlices(video){
  const [subs, clips] = await Promise.all([videoSubs(video.id), load(`subtitles/${video.id}/clips.json`).then(res=>res.json())]);
  const shown = clips.filter(clip=>clip.shown && clip.seconds===FREE_SECONDS);
  if (!shown.length) throw Object.assign(new Error(`${video.id}: no clips at your level`), {retryable:false});
  return shown.map(({s, e, quiz})=>({video, subs, s, e, quiz:quiz && quizFor(quiz, video, subs.et, subs.en)}));
}

const quizFor = (quiz, video, et, en) => ({...quiz, key:`${video.id}/${quiz.cue}/${quiz.question}`,
  et:et[quiz.cue]?.words.join(' ') ?? '', en:en[quiz.cue]?.words.join(' ') ?? ''});

const PER_LEVEL = 20, QUIZ_EVERY = 5, MAX_MISSED = 50, WORD_MILESTONES = [50, 100, 250, 500, 1000];
const RANKS = [[1, 'Algaja'], [3, 'Õppija'], [6, 'Rääkija'], [10, 'Eestlane']];
const MISSIONS = [
  {key:'correct', goal:10, icon:'🎯', label:'right'},
  {key:'watched', goal:15, icon:'▶', label:'shorts'},
  {key:'bestRun', goal:3, icon:'🔥', label:'in a row'},
];
const today = () => new Date().toLocaleDateString('sv');
const yesterday = () => new Date(Date.now()-864e5).toLocaleDateString('sv');
const stats = {free:0, streak:0, day:today(), correct:0, watched:0, bestRun:0, days:0, goalDay:'', ...saved('stats', {})};
if (stats.day!==today()) Object.assign(stats, {day:today(), correct:0, watched:0, bestRun:0});
let missed = saved('missed', []), learned = saved('learned', []);
const journey = {next:0, results:{}, ...saved('journey', {})};
const rank = () => RANKS.findLast(([from])=>level>=from)[1];
const dailyStreak = () => [today(), yesterday()].includes(stats.goalDay) ? stats.days : 0;
const missionsDone = () => MISSIONS.every(({key, goal})=>stats[key]>=goal);

function finishDay(){
  if (!missionsDone() || stats.goalDay===today()) return false;
  stats.days = stats.goalDay===yesterday() ? stats.days+1 : 1;
  stats.goalDay = today();
  return true;
}

function saveProgress(){
  save('journey', journey);
  save('stats', stats);
  save('missed', missed);
  save('learned', learned);
}

function showError(err){
  feed.className = 'ph';
  feed.textContent = `Could not load: ${err.message}`;
}

const [{channels, videos}, {levels:mapLevels}] = await Promise.all([
  load('config.json').then(res=>res.json()),
  load('map.json').then(res=>res.json()),
]).catch(err=>{ showError(err); throw err; });
const lessons = mapLevels.flatMap((stage, n)=>stage.lessons.map(lesson=>({...lesson, level:n+1}))).map((lesson, index)=>({...lesson, index}));
const videoById = Object.fromEntries(videos.map(video=>[video.id, video]));
const mapDone = () => journey.next>=lessons.length;
const levelNow = () => mapDone() ? mapLevels.length + 1 + Math.floor(stats.free/PER_LEVEL) : lessons[journey.next].level;
let level = levelNow();
const levelLessons = () => lessons.filter(lesson=>lesson.level===level);
const lessonsLeft = () => levelLessons().filter(lesson=>lesson.index>=journey.next).length;
const levelPercent = () => mapDone() ? Math.round(stats.free%PER_LEVEL / PER_LEVEL * 100) : Math.round((1 - lessonsLeft()/levelLessons().length) * 100);
const levelNote = () => mapDone()
  ? `${plural(PER_LEVEL-stats.free%PER_LEVEL, 'more right answer')} to level ${level+1}`
  : `${plural(lessonsLeft(), 'more lesson')} to ${level===mapLevels.length ? 'finish the map' : `level ${level+1}`}`;
const levelTitle = () => mapDone() ? `Level ${level}` : `Level ${level} · ${mapLevels[level-1].theme}`;
const CARDS_AHEAD = 3, RETRY_MS = 5000, SEEK_TIMEOUT_MS = 3000, HOLD_MS = 1200;
const slices = [], cards = [];
const playable = [...videos], unseen = {};
let queue = [], lastChannel = null, loading = false;
let shortsSinceQuiz = 0, plannedLesson = journey.next, pending = [];
const isQuiz = i => !slices[i]?.video;
const sleep = ms => new Promise(done=>setTimeout(done, ms));

function sentenceSubs({s, e, et, en, pairs}){
  return {et:[{s, e, words:toWords(et), pairs}], en:[{s, e, words:toWords(en), pairs:[]}]};
}

const reviewQuiz = () => ({...missed[Math.floor(Math.random()*missed.length)], review:true});

async function lessonCards(lesson, replay=false){
  const shorts = await Promise.all(lesson.shorts.filter(short=>videoById[short.video]).map(async (short, k)=>({
    video:videoById[short.video], s:short.s, e:short.e, round:k+1, lesson:lesson.index, hold:!!short.pairs,
    subs:short.pairs ? sentenceSubs(short) : await videoSubs(short.video),
  })));
  const quiz = lesson.quizzes[Math.floor(Math.random()*lesson.quizzes.length)];
  if (!quiz) return shorts;
  return [...shorts, {quiz:{...quiz, key:`lesson:${lesson.index}`, lesson:lesson.index, review:replay}}];
}

function pickQuiz(){
  if (missed.length && Math.random()<0.3) return reviewQuiz();
  return slices.slice(-shortsSinceQuiz).reverse().find(sl=>sl.quiz)?.quiz;
}

const icon = (name, body) => `<svg class="${name}" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
const langIcon = code => icon('cc', `<rect x="2" y="4" width="20" height="16" rx="3"/><text x="12" y="15.2" text-anchor="middle">${code}</text>`);

const captionsOpen = () => document.body.classList.contains('captionsOpen');
const plural = (n, word) => `${n} ${word}${n===1 ? '' : 's'}`;
const escapeHtml = text => text.replace(/[&<>"']/g, ch=>`&#${ch.charCodeAt(0)};`);

const dotsHtml = round => Array.from({length:QUIZ_EVERY}, (_, k)=>`<i class="${k<round ? 'on' : ''}"></i>`).join('');
const mapIcon = icon('map', '<path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2z"/><path d="M9 4v14M15 6v14"/>');
const statsHtml = round => `<span class="lv">Lv ${level}</span><span class="dots">${dotsHtml(round)}</span><span class="bar" style="--p:${levelPercent()}%"></span>`;
const statsLabel = round => `Level ${level}, ${levelPercent()}% to level ${level+1}. Short ${Math.min(round, QUIZ_EVERY)} of ${QUIZ_EVERY} before the quiz`;

function missionHtml({key, goal, icon, label}){
  const done = stats[key]>=goal;
  return `<span class="mission${done ? ' done' : ''}">${done ? '✓' : icon} ${Math.min(stats[key], goal)}/${goal} ${label}</span>`;
}

const hudHtml = () => `
  <p class="rank"><b>${rank()}</b> · ${levelTitle()} <button class="mapToggle textButton">${mapIcon} Map</button></p>
  <div class="levelBar" role="progressbar" aria-label="Level progress" aria-valuenow="${levelPercent()}" aria-valuemin="0" aria-valuemax="100"><span style="width:${levelPercent()}%"></span></div>
  <p class="levelNote">${levelPercent()}% · ${levelNote()}</p>
  <p class="counters"><span title="Days in a row with all missions done">📅 ${plural(dailyStreak(), 'day')}</span><span title="Right answers in a row">🔥 ${stats.streak}</span><span title="Words learned">📚 ${plural(learned.length, 'word')}</span></p>
  <div class="missions">${MISSIONS.map(missionHtml).join('')}</div>`;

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
      <div class="stats" role="img" data-round="${sl.round}" aria-label="${statsLabel(sl.round)}">${statsHtml(sl.round)}</div>
      <button class="mapToggle" aria-label="Map"><span class="round">${mapIcon}</span></button>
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
  if (!first) countWatched();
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
  while (slices.length-active <= CARDS_AHEAD){
    const started = generation;
    if (!pending.length && plannedLesson<lessons.length){
      try {
        const added = await lessonCards(lessons[plannedLesson]);
        if (started!==generation) continue;
        pending.push(...added);
        if (missed.length && Math.random()<0.3) pending.push({quiz:reviewQuiz()});
        plannedLesson++;
      } catch (err){
        console.error(err);
        if (started!==generation) continue;
        if (!slices.length) showError(err);
        await sleep(RETRY_MS);
        continue;
      }
    }
    if (pending.length){ appendCards([pending.shift()]); continue; }
    if (!playable.length) break;
    const video = nextVideo();
    try {
      const slice = await nextSlice(video);
      if (started!==generation) continue;
      appendCards([{...slice, round:Math.min(++shortsSinceQuiz, QUIZ_EVERY)}]);
      const quiz = shortsSinceQuiz>=QUIZ_EVERY && pickQuiz();
      if (quiz){ appendCards([{quiz}]); shortsSinceQuiz = 0; }
    } catch (err){
      console.error(err);
      if (started!==generation) continue;
      if (err.retryable===false) playable.splice(playable.indexOf(video), 1);
      if (!slices.length && (err.retryable!==false || !playable.length)) showError(err);
      if (err.retryable!==false) await sleep(RETRY_MS);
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

let holdTimer;
function endShort(sl){
  if (!sl.hold) return restart();
  player.pauseVideo();
  const shown = active;
  holdTimer = setTimeout(()=>{ if (active===shown && !userPaused) restart(); }, HOLD_MS);
}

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

function dropAhead(){
  for (const card of cards.splice(active+1)){ io.unobserve(card); card.remove(); }
  slices.splice(active+1);
  shortsSinceQuiz = 0;
  pending = [];
  plannedLesson = journey.next;
  generation++;
}

async function replayLesson(index){
  closeMap();
  const added = await lessonCards(lessons[index], true);
  dropAhead();
  pending = added;
  loadAhead();
  for (let tries = 0; tries<50 && !cards[active+1]; tries++) await sleep(100);
  cards[active+1]?.scrollIntoView();
}

const mapView = Object.assign(document.createElement('div'), {id:'mapView', hidden:true});
mapView.setAttribute('role', 'dialog');
mapView.setAttribute('aria-label', 'Your map');
document.body.append(mapView);
let pausedByMap = false;

function lessonState(lesson){
  return journey.results[lesson.index] ?? (lesson.index===journey.next ? 'current' : lesson.index>journey.next ? 'locked' : 'learned');
}

const STATE_ICONS = {learned:'✓', review:'↻', current:'▶', locked:'🔒'};
const STATE_LABELS = {learned:'learned, tap to watch again', review:'to review, tap to watch again', current:'current lesson', locked:'locked'};

function mapHtml(){
  return `<div class="mapHead"><h2>Your map</h2><button class="mapClose" aria-label="Close map">×</button></div>
    <p class="mapSummary">${plural(Object.values(journey.results).filter(state=>state==='learned').length, 'word')} learned · ${Math.min(journey.next, lessons.length)} of ${lessons.length} lessons done</p>
    ${mapLevels.map((stage, n)=>{
      const own = lessons.filter(lesson=>lesson.level===n+1);
      const done = own.filter(lesson=>lesson.index<journey.next).length;
      return `<section class="mapLevel${n+1===level && !mapDone() ? ' here' : ''}">
        <h3><span>Level ${n+1} · ${escapeHtml(stage.theme)}</span><span class="count">${done}/${own.length}</span></h3>
        ${own.map(lesson=>{
          const state = lessonState(lesson), open = state==='learned' || state==='review';
          return `<button class="lessonRow ${state}" data-lesson="${lesson.index}" ${open ? '' : 'disabled'} aria-label="${escapeHtml(lesson.word)}, ${STATE_LABELS[state]}">
            <span class="state" aria-hidden="true">${STATE_ICONS[state]}</span>
            <span class="word">${escapeHtml(lesson.word)}</span>
            <span class="meaning">${escapeHtml(lesson.english)}</span></button>`;
        }).join('')}
      </section>`;
    }).join('')}`;
}

function openMap(){
  mapView.innerHTML = mapHtml();
  mapView.hidden = false;
  document.body.classList.add('mapOpen');
  pausedByMap = !isQuiz(active) && !userPaused && ready;
  if (pausedByMap) togglePlay();
  mapView.querySelector('.here')?.scrollIntoView({block:'center'});
  mapView.querySelector('.mapClose').focus();
}

function closeMap(){
  if (mapView.hidden) return;
  mapView.hidden = true;
  document.body.classList.remove('mapOpen');
  if (pausedByMap && userPaused) togglePlay();
  pausedByMap = false;
}

mapView.addEventListener('click', ev=>{
  const row = ev.target.closest('.lessonRow');
  if (row && !row.disabled) replayLesson(+row.dataset.lesson);
  else if (ev.target.closest('.mapClose')) closeMap();
});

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
  const news = right ? scoreRight(quiz) : scoreWrong(quiz);
  const lines = right ? [stats.streak>1 ? `🔥 ${stats.streak} in a row` : 'Correct!'] : [];
  if (news.level) lines.push(`🎉 Level ${level} unlocked!${news.shorts ? ` ${news.shorts}` : ''}`);
  if (news.rank) lines.push(`🏅 New rank: ${rank()}`);
  if (news.finished) lines.push('🗺 You finished the map!');
  if (news.day) lines.push('✓ All daily missions done');
  if (news.words) lines.push(`📚 ${news.words} words learned!`);
  const points = quiz.lesson===undefined ? `+${100/PER_LEVEL}%` : '+1 word';
  card.querySelector('.feedback').innerHTML = right
    ? `<p class="points">${points}</p>${lines.map(line=>`<p>${line}</p>`).join('')}`
    : `<p>Not quite. It was <b>${escapeHtml(quiz.answer)}</b>.</p><p class="sentence inEt">${escapeHtml(quiz.et)}</p><p class="sentence inEn">${escapeHtml(quiz.en)}</p>${news.level ? `<p>🎉 Level ${level} unlocked!</p>` : ''}`;
  if (right && (lines.length>1 || stats.streak%5===0)) celebrate(card);
  refreshStats();
}

function finishLesson(quiz, right){
  const index = quiz.lesson;
  if (index===undefined) return {};
  journey.results[index] = right || journey.results[index]==='learned' ? 'learned' : 'review';
  if (quiz.review || index<journey.next) return {};
  journey.next = Math.max(journey.next, index+1);
  return moveLevel();
}

function moveLevel(){
  const before = {level, rank:rank()};
  level = levelNow();
  if (level===before.level) return {};
  return {level:true, rank:rank()!==before.rank, finished:mapDone() && before.level===mapLevels.length,
          shorts:mapLevels[level-1] && mapLevels[level-1].shorts!==mapLevels[before.level-1]?.shorts ? `Shorts are now ${mapLevels[level-1].shorts}.` : ''};
}

function scoreRight(quiz){
  stats.streak++;
  stats.bestRun = Math.max(stats.bestRun, stats.streak);
  stats.correct++;
  const news = {};
  if (!learned.includes(quiz.key)){
    learned.push(quiz.key);
    if (WORD_MILESTONES.includes(learned.length)) news.words = learned.length;
  }
  if (quiz.lesson===undefined && mapDone()) stats.free++;
  Object.assign(news, quiz.lesson===undefined ? moveLevel() : finishLesson(quiz, true));
  news.day = finishDay();
  missed = missed.filter(item=>item.key!==quiz.key);
  saveProgress();
  return news;
}

function scoreWrong(quiz){
  stats.streak = 0;
  const {review, ...item} = quiz;
  missed = [item, ...missed.filter(other=>other.key!==quiz.key)].slice(0, MAX_MISSED);
  const news = finishLesson(quiz, false);
  saveProgress();
  return news;
}

function countWatched(){
  stats.watched++;
  finishDay();
  saveProgress();
  refreshStats();
}

function refreshStats(){
  document.querySelectorAll('.stats').forEach(el=>{
    const round = +el.dataset.round;
    el.innerHTML = statsHtml(round);
    el.setAttribute('aria-label', statsLabel(round));
  });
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
  clearTimeout(holdTimer);
  active = i; seekTarget = null; dragging = false;
  setPaused(false);
  setCaptionsOpen(false);
  feed.style.setProperty('--active', i);
  if (!isQuiz(i)) countWatched();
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
  if (seekTarget===null && playing) t >= sl.e ? endShort(sl) : cards[active].classList.add('live');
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
  if (ev.target.closest('.mapToggle')) return openMap();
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
  if (!mapView.hidden){ if (ev.key==='Escape') closeMap(); return; }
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
