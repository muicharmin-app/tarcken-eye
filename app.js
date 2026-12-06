'use strict';
/*
  みてちょう — 弱視の人のための、カメラと声でAIに聞くアプリ（試作）

  しくみの概要
  - 開くとカメラとマイクをつけ、Gemini Live API に WebSocket（つなぎっぱなしの通信）で接続する
  - マイクの音（0.1秒ごと）とカメラの画像（1秒に1枚）を送り、AIの声を受け取って流す
  - AIは「道具」を2つ持っている
      read_closely … 高画質の写真を撮って、細かい字を別のAIで正確に読む
      call_family  … 家族（最大4人）のだれかに写真を送って電話をかける
  - APIキーなどの設定は、このスマホのブラウザの中（localStorage）にだけ保存する
*/

const APP_VERSION = '12/06-1'; // 更新されたか確かめる用（設定画面のいちばん上に出る）
const API = 'https://generativelanguage.googleapis.com/v1beta';
const WS_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
// 写真で読むときに使うAI（上から順に試す）
// 混んでいて断られたら、次のAIに切り替える
const OCR_MODELS = ['gemini-flash-latest', 'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-pro-latest', 'gemini-2.5-flash', 'gemini-flash-lite-latest'];
const VOICE = 'Kore';               // 保存済みのお知らせの声（読み上げ用）の名前。会話のAIの声は aiVoice()
const DEFAULT_AI_VOICE = 'Gero';    // 会話のAIの声：低くて、はっきり、親しみやすい男性の声
// 会話のAIの声。設定で変えられる。使えなかったときは Kore に戻す
function aiVoice() {
  if (st.voiceFallback) return 'Kore';
  return (S.voice || '').trim() || DEFAULT_AI_VOICE;
}
const IDLE_MS = 3 * 60 * 1000;     // 3分なにも話さなければ休む（料金の節約）
const SLEEP_STOP_MS = 10 * 60 * 1000; // 休んだまま10分たったら、完全に終わる
const YEN_PER_MIN = 8;             // 料金の目安（多めに見積もり）
// 使いすぎ防止のふつうの値（設定画面で変えられる）
const DEFAULT_SESSION_MIN = 15, DEFAULT_DAILY_MIN = 30, DEFAULT_MONTH_MIN = 300;
const WAKE_LEVEL = 0.05;           // 休んでいるときに「声がした」とみなす音の大きさ
const FRAME_MS = 1000;             // カメラ画像を送る間隔
const FRAME_MAX = 768;             // ライブで送る画像の長い辺（ピクセル）
const PHOTO_MAX = 1600;            // 写真で読むときの長い辺（ピクセル）
const READ_TIMEOUT_MS = 25000;     // 写真で読むのを待つ上限（これを過ぎたらあきらめて伝える）

const $ = (id) => document.getElementById(id);

// ---------- 設定（このスマホの中だけに保存） ----------
const STORE = 'mite-settings';
function loadSettings() {
  try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; }
}
function saveSettings(s) {
  try { localStorage.setItem(STORE, JSON.stringify(s)); } catch {}
}
let S = loadSettings();
const family = () => (S.family || []).filter((p) => p && p.name);
const userName = () => (S.name || '').trim() || 'あなた';

// ---------- 状態 ----------
const st = {
  ctx: null, stream: null, mic: null, ws: null,
  model: null, ready: false, wantOpen: false,
  sleeping: false, hiddenPaused: false, busySon: false,
  handle: null, greeted: false, retries: 0, retryTimer: null,
  playTime: 0, sources: new Set(), lastPhoto: null,
  lastActivity: Date.now(), loudCount: 0,
  preRoll: [],               // 休み中の直近の音（起きたときに最初の言葉が切れないように）
  answer: '', answers: [], questions: [],
  frameTimer: null, idleTimer: null, wakeLock: null,
  ended: false, sleepAt: 0, sessionMs: 0, warned: false,
  lastError: '',
};

// ---------- 画面表示 ----------
function setStatus(text, cls = '') {
  const el = $('status');
  el.textContent = text;
  el.className = cls;
}
function renderFamily() {
  const nav = $('family');
  nav.textContent = '';
  const fam = family();
  nav.className = 'n' + fam.length;
  // 家族ボタンは、設定の「家族に電話する機能を使う」がオンのときに出す（初期はオン）
  nav.hidden = !fam.length || (S.showFamily === false);
  for (const person of fam) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = `${person.name}に電話`;
    b.setAttribute('aria-label', `${person.name}に電話`);
    holdToPress(b, () => {
      if (st.ctx && st.ctx.state === 'suspended') st.ctx.resume();
      askFamily(person, b);
    });
    nav.appendChild(b);
  }
}

// 長押し（約1秒）で反応するボタン。ちょっと触っただけでは送らない。
// 押している間は左から白く塗られていき、満タンで実行する。
const HOLD_MS = 1000;
function holdToPress(btn, action) {
  let timer = null, fired = false;
  btn.style.touchAction = 'none';
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  btn.addEventListener('pointerdown', (e) => {
    if (st.busySon || st.inCall) return; // 映像通話中は使わない
    fired = false;
    try { btn.setPointerCapture(e.pointerId); } catch {}
    btn.style.setProperty('--hold', `${HOLD_MS}ms`);
    btn.classList.add('holding');
    buzz(30);
    timer = setTimeout(() => {
      timer = null;
      fired = true;
      btn.classList.remove('holding');
      action();
    }, HOLD_MS);
  });
  const release = () => {
    btn.classList.remove('holding');
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
    if (!fired) {
      // 短く触っただけ：何も送らず、やり方を知らせる
      const prev = $('status').textContent, cls = $('status').className;
      setStatus('長く押すと電話します');
      setTimeout(() => { if ($('status').textContent === '長く押すと電話します') setStatus(prev, cls); }, 2500);
    }
  };
  btn.addEventListener('pointerup', release);
  btn.addEventListener('pointercancel', release);
}

// ひらがな → カタカナ（漢字などはそのまま）
function toKatakana(str) {
  return str.replace(/[\u3041-\u3096]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
}

// ---------- 会話の記録（設定画面で見られる。原因を調べる用） ----------
const LOG_KEY = 'mite-log';
let logs = [];
try { logs = JSON.parse(localStorage.getItem(LOG_KEY)) || []; } catch {}
function logEv(kind, text = '') {
  const now = Date.now();
  const last = logs[logs.length - 1];
  if (last && last.k === kind && (kind === '👂' || kind === '🔊') && now - last.t < 4000) {
    last.x += text; last.t = now;
  } else {
    logs.push({ k: kind, x: text, t: now });
    if (logs.length > 80) logs.shift();
  }
  clearTimeout(logEv.timer);
  logEv.timer = setTimeout(() => { try { localStorage.setItem(LOG_KEY, JSON.stringify(logs)); } catch {} }, 1000);
}
function logText() {
  const fmt = (t) => new Date(t).toLocaleTimeString('ja-JP');
  return [`版 ${APP_VERSION} / 会話AI ${st.model || '-'} / 最後のエラー ${st.lastError || 'なし'}`,
    ...logs.map((l) => `${fmt(l.t)} ${l.k} ${l.x}`)].join('\n');
}
function renderLog() {
  const fmt = (t) => new Date(t).toLocaleTimeString('ja-JP');
  const name = { '👂': '👂聞こえた', '🔊': '🔊AI', '⛔': '⛔止まった', '✅': '✅話し終わり', '📷': '📷写真で読む', '📞': '📞電話', '💤': '💤', '🔌': '🔌' };
  $('sLog').textContent = logs.length
    ? logs.slice().reverse().map((l) => `${fmt(l.t)} ${name[l.k] || l.k} ${l.x}`).join('\n')
    : '（まだ記録はありません）';
}

// ---------- 音の出口（すべての音の大きさをそろえる） ----------
// コンプレッサー：大きすぎる音を抑え、小さい音を持ち上げる。最後に全体の音量を上げる。
function out() {
  const ctx = st.ctx;
  if (!st.outNode || st.outNode.context !== ctx) {
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -24;
    comp.knee.value = 12;
    comp.ratio.value = 4;
    comp.attack.value = 0.005;
    comp.release.value = 0.25;
    const master = ctx.createGain();
    master.gain.value = 1.0; // コンプレッサー自身が音を持ち上げるので、ここでは上げない（上げると音が割れる）
    comp.connect(master).connect(ctx.destination);
    st.outNode = comp;
  }
  return st.outNode;
}

// ---------- 効果音と振動 ----------
function tone(freqs, dur = 0.12, gap = 0.04, vol = 0.35) {
  const ctx = st.ctx;
  if (!ctx) return;
  let t = ctx.currentTime + 0.01;
  for (const f of freqs) {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'sine'; o.frequency.value = f;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.01);
    g.gain.linearRampToValueAtTime(0, t + dur);
    o.connect(g).connect(out());
    o.start(t); o.stop(t + dur + 0.02);
    t += dur + gap;
  }
}
const sound = {
  ready: () => { tone([660, 880]); buzz(80); },
  sleep: () => { tone([660, 440], 0.18); buzz([60, 80, 60]); },
  shutter: () => { tone([1320, 1760], 0.09, 0.02, 0.4); buzz(150); }, // 「ピロン」
  tick: () => tone([520], 0.06, 0, 0.2),
  press: () => { tone([880, 1100, 1320], 0.1); buzz([200, 100, 200]); },
  error: () => { tone([300, 220], 0.25); buzz([400, 150, 400]); },
};
function buzz(p) { try { navigator.vibrate && navigator.vibrate(p); } catch {} }

// ---------- アプリ自身のお知らせの声 ----------
// Chrome は「画面をさわる前」はスマホの読み上げ機能で声を出させないことがある。
// そこで、Google の読み上げAI（TTS）で声を作り、AIの返事と同じ通り道（AudioContext）で流す。
// 作った声はスマホに保存して使い回す（2回目からは通信も料金もかからない）。
const TTS_CACHE = 'mite-voice-v2'; // v2：最後の余計な音を切るようにしたので作り直す
let ttsModelP = null;
async function ttsModel() {
  if (!ttsModelP) {
    ttsModelP = (async () => {
      try {
        const c = JSON.parse(localStorage.getItem('mite-tts-model') || 'null');
        if (c && Date.now() - c.at < 7 * 24 * 3600 * 1000) return c.name;
      } catch {}
      const r = await fetch(`${API}/models?pageSize=1000`, { headers: { 'x-goog-api-key': S.key } });
      if (!r.ok) throw new Error('models ' + r.status);
      const ms = ((await r.json()).models || []).filter((m) =>
        /tts/.test(m.name) && (m.supportedGenerationMethods || []).includes('generateContent'));
      const score = (n) => (/lite/.test(n) ? 0 : 5) + (/preview/.test(n) ? -1 : 0)
        + parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [0, 0])[1]) * 10;
      ms.sort((a, b) => score(b.name) - score(a.name));
      if (!ms.length) throw new Error('読み上げAIなし');
      const name = ms[0].name;
      try { localStorage.setItem('mite-tts-model', JSON.stringify({ name, at: Date.now() })); } catch {}
      return name;
    })().catch((e) => { ttsModelP = null; throw e; });
  }
  return ttsModelP;
}
async function ttsGet(text, timeoutMs = 8000, cacheOnly = false) {
  const keyUrl = `https://voice.local/${encodeURIComponent(VOICE + '|' + text)}`;
  let cache = null;
  try { cache = await caches.open(TTS_CACHE); const hit = await cache.match(keyUrl); if (hit) return await hit.json(); } catch {}
  if (!S.key || cacheOnly) return null;
  if (Date.now() < (st.ttsWaitUntil || 0)) return null; // 回数制限で休み中
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const model = await ttsModel();
    const r = await fetch(`${API}/${model}:generateContent`, {
      method: 'POST', signal: ac.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': S.key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE } } },
        },
      }),
    });
    if (r.status === 429) st.ttsWaitUntil = Date.now() + 60000; // 頼みすぎ：1分休む
    if (!r.ok) throw new Error(`tts ${r.status}`);
    const j = await r.json();
    const part = ((j.candidates || [])[0]?.content?.parts || []).find((p) => p.inlineData);
    if (!part) throw new Error('tts 音声なし');
    const v = { data: part.inlineData.data, mime: part.inlineData.mimeType };
    try { if (cache) await cache.put(keyUrl, new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } })); } catch {}
    return v;
  } catch (e) {
    logEv('🔈', `声を作れず：${e.message || e}`);
    return null;
  } finally { clearTimeout(timer); }
}
// よく使うお知らせの声を、先に作っておく
async function warmVoices() {
  // 回数制限にかからないよう、よく使うものだけを、10秒ずつ間をあけて作る（保存済みのものは飛ばす）
  const list = ['はい、見えています。どうぞ。', '撮りました。', END_TEXT.user[2],
    '電話の画面が出たら、緑のボタンを押してください。',
    ...family().map((p) => `${p.name}さんに写真を送って、電話をかけます。`),
    'あと1分で、いったん終わります。', END_TEXT.sleep[2]];
  for (const t of list) {
    if (st.ended) return;
    let cached = false;
    try { cached = !!(await (await caches.open(TTS_CACHE)).match(`https://voice.local/${encodeURIComponent(VOICE + '|' + t)}`)); } catch {}
    if (cached) continue;
    while (Date.now() < (st.ttsWaitUntil || 0)) { if (st.ended) return; await new Promise((r) => setTimeout(r, 5000)); }
    await ttsGet(t, 20000);
    await new Promise((r) => setTimeout(r, 10000));
  }
}
// 声を作るAIが、言い終わったあとに付け足す余計な音を切り落とす。
// 「言い終わるはずの時間」を過ぎてから、0.5秒以上の無音のあとに鳴る短い音は余計な音とみなす。
function trimTail(buf, text) {
  const ch = buf.getChannelData(0), rate = buf.sampleRate;
  const win = Math.floor(rate * 0.02);
  const nw = Math.floor(ch.length / win);
  if (nw < 10) return buf;
  const rms = new Float32Array(nw);
  let peak = 0;
  for (let w = 0; w < nw; w++) {
    let sum = 0;
    for (let i = w * win; i < (w + 1) * win; i++) sum += ch[i] * ch[i];
    rms[w] = Math.sqrt(sum / win);
    if (rms[w] > peak) peak = rms[w];
  }
  const thr = Math.max(0.01, peak * 0.06);
  const expected = Math.max(1, text.replace(/[、。！？\s]/g, '').length / 6); // 秒（1秒に約6文字）
  let lastVoiced = -1, gapStart = -1, cut = -1;
  for (let w = 0; w < nw; w++) {
    if (rms[w] > thr) {
      if (gapStart >= 0 && (w - gapStart) * 0.02 >= 0.5 && gapStart * 0.02 >= expected * 0.7) {
        // この無音のあとが短ければ、余計な音として切る
        let rest = 0;
        for (let k = w; k < nw; k++) if (rms[k] > thr) rest = k;
        if ((rest - w) * 0.02 < 1.2) { cut = gapStart; break; }
      }
      lastVoiced = w; gapStart = -1;
    } else if (gapStart < 0 && lastVoiced >= 0) {
      gapStart = w;
    }
  }
  const end = cut >= 0 ? cut : lastVoiced + 1;
  const keep = Math.min(ch.length, Math.floor((end * 0.02 + 0.15) * rate));
  if (keep >= ch.length - win) return buf;
  const nb = st.ctx.createBuffer(1, keep, rate);
  const d = nb.getChannelData(0);
  d.set(ch.subarray(0, keep));
  const fade = Math.min(keep, Math.floor(rate * 0.03)); // 最後をなめらかに消す
  for (let i = 0; i < fade; i++) d[keep - 1 - i] *= i / fade;
  if (cut >= 0) logEv('🔈', `余計な音を切った（${(ch.length / rate).toFixed(1)}→${(keep / rate).toFixed(1)}秒）「${text}」`);
  return nb;
}
function playVoice(v) {
  return new Promise((resolve) => {
    try {
      const rate = parseInt((/rate=(\d+)/.exec(v.mime || '') || [])[1] || '24000', 10);
      const bytes = b64ToBytes(v.data);
      const n = bytes.length >> 1;
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const buf = st.ctx.createBuffer(1, n, rate);
      const ch = buf.getChannelData(0);
      for (let i = 0; i < n; i++) ch[i] = dv.getInt16(i * 2, true) / 32768;
      const src = st.ctx.createBufferSource();
      src.buffer = trimTail(buf, v.text || '');
      src.connect(out());
      st.sayingSrc = src;
      src.onended = () => { if (st.sayingSrc === src) st.sayingSrc = null; resolve(); };
      // 少し間をあけてから流す（出だしが欠けないように）
      src.start(st.ctx.currentTime + 0.25);
    } catch { resolve(); }
  });
}
function speakBuiltin(text) {
  return new Promise((resolve) => {
    try {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'ja-JP'; u.rate = 0.95;
      u.onend = () => resolve();
      u.onerror = (e) => { logEv('🔈', `読み上げ失敗：${e.error}`); resolve(); };
      speechSynthesis.cancel();
      speechSynthesis.speak(u);
      setTimeout(resolve, 15000);
    } catch { resolve(); }
  });
}
// お知らせを話す。話している間はマイクの音をAIに送らない（AIがお知らせに反応しないように）
// お知らせを話す。
// 会話のAIとつながっていれば、AI本人に読み上げてもらう（声がそろう・回数制限なし）。
// つながっていなければ、スマホに保存済みの声 → スマホの読み上げ機能 の順に試す。
async function say(text) {
  if (st.ready && !st.ended && st.ws && st.ws.readyState === 1) return sayLive(text);
  return sayLocal(text);
}
async function sayLive(text) {
  {
    logEv('🔈', `AIに読み上げ依頼「${text}」`);
    const done = new Promise((resolve) => {
      st.announceWaiters = st.announceWaiters || [];
      st.announceWaiters.push(resolve);
      setTimeout(resolve, 8000);
    });
    // 家族の名前はカタカナにして渡す（ひらがなだと読み間違えることがあるため）
    let spoken = text;
    for (const p of family()) spoken = spoken.split(p.name).join(toKatakana(p.name));
    send({ clientContent: { turns: [{ role: 'user', parts: [{ text: `（読み上げ）「${spoken}」` }] }], turnComplete: true } });
    await done;
  }
}
async function sayLocal(text) {
  try { if (st.sayingSrc) st.sayingSrc.stop(); } catch {}
  const v = st.ctx && st.ctx.state === 'running' ? await ttsGet(text, 0, true) : null;
  st.sayCount = (st.sayCount || 0) + 1; // 流している間だけ、マイクの音をAIに送らない
  try {
    if (v) await playVoice({ ...v, text });
    else await speakBuiltin(text);
  } finally {
    st.sayCount--;
  }
}
function announceDone() {
  const ws = st.announceWaiters || [];
  st.announceWaiters = [];
  ws.forEach((r) => r());
}

// ---------- 起動 ----------
async function start() {
  renderFamily();
  if (!S.key || location.hash === '#settings') { openSettings(); return; }
  const over = overLimit();
  if (over) { stopAll(over); return; }
  st.ended = false;
  st.sessionMs = 0;
  st.warned = false;
  $('endCover').hidden = true;
  $('endBtn').hidden = false;

  if (!st.ctx) st.ctx = new AudioContext();
  if (st.ctx.state === 'suspended') {
    try { await Promise.race([st.ctx.resume(), new Promise((r) => setTimeout(r, 400))]); } catch {}
  }
  if (st.ctx.state === 'suspended') {
    // スマホの決まりで、音を出すには一度画面をさわる必要があるとき
    const cover = $('startCover');
    cover.hidden = false;
    cover.onclick = async () => { cover.hidden = true; await st.ctx.resume(); start(); };
    return;
  }

  setStatus('準備しています');
  try {
    await startMedia();
  } catch (e) {
    st.lastError = 'カメラ/マイク: ' + (e && e.message);
    setStatus('カメラかマイクが使えません', 'error');
    sound.error();
    say('カメラかマイクが使えません。');
    return;
  }
  keepScreenOn();
  watchCamera();
  watchForFamily();
  st.wantOpen = true;
  connect();
  if (!st.idleTimer) st.idleTimer = setInterval(checkIdle, 5000);
}

async function startMedia(force = false) {
  if (!force && st.stream && st.stream.getTracks().every((t) => t.readyState === 'live')) return;
  if (st.stream) st.stream.getTracks().forEach((t) => t.stop());
  st.stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const video = $('video');
  video.srcObject = st.stream;
  try { await video.play(); } catch {}

  if (!st.mic) await st.ctx.audioWorklet.addModule('mic-worklet.js');
  if (st.mic) { try { st.mic.src.disconnect(); } catch {} }
  const src = st.ctx.createMediaStreamSource(st.stream);
  const node = st.mic ? st.mic.node : new AudioWorkletNode(st.ctx, 'mic-processor');
  if (!st.mic) {
    const mute = st.ctx.createGain(); mute.gain.value = 0;
    node.connect(mute).connect(st.ctx.destination);
    node.port.onmessage = onMic;
  }
  src.connect(node);
  st.mic = { src, node };
}

// カメラの見張り：映像が止まっていたら、カメラをつなぎ直す（起動時にまれに固まるため）
function watchCamera() {
  clearInterval(st.camWatch);
  st.camStall = 0;
  st.lastVT = -1;
  st.camWatch = setInterval(async () => {
    if (st.ended || st.stopping || document.hidden || !st.stream || st.camFixing) return;
    const v = $('video');
    const t = v.currentTime;
    const stuck = t === st.lastVT || v.videoWidth === 0 || v.paused;
    st.lastVT = t;
    st.camStall = stuck ? st.camStall + 1 : 0;
    if (st.camStall < 2) return; // 約4秒止まっていたら
    st.camFixing = true;
    st.camStall = 0;
    logEv('📹', '映像が止まったので、カメラをつなぎ直し');
    try { await startMedia(true); } catch (e) { logEv('📹', `つなぎ直し失敗：${e.message || e}`); }
    st.camFixing = false;
  }, 2000);
}

async function keepScreenOn() {
  try {
    if ('wakeLock' in navigator && !st.wakeLock) {
      st.wakeLock = await navigator.wakeLock.request('screen');
      st.wakeLock.addEventListener('release', () => { st.wakeLock = null; });
    }
  } catch {}
}

// ---------- マイクの音 ----------
let meterLevel = 0, meterQueued = false;
function showMeter(level) {
  meterLevel = Math.max(meterLevel * 0.6, Math.min(1, level * 10));
  if (meterQueued) return;
  meterQueued = true;
  requestAnimationFrame(() => {
    meterQueued = false;
    const on = st.ready && !st.ended;
    $('meter').style.transform = `scaleX(${on ? meterLevel.toFixed(3) : 0})`;
  });
}
function onMic(ev) {
  const { pcm, level } = ev.data;
  if (level !== undefined) showMeter(level);
  if (level !== undefined && st.sleeping && !st.hiddenPaused) {
    st.loudCount = level > WAKE_LEVEL ? st.loudCount + 1 : 0;
    if (st.loudCount >= 6) wake(); // 約0.15秒つづけて声がしたら起きる
  }
  if (!pcm || st.sayCount > 0) return;
  const b64 = bufToB64(pcm);
  if (st.ready && !st.sleeping && st.ws && st.ws.readyState === 1) {
    send({ realtimeInput: { audio: { data: b64, mimeType: 'audio/pcm;rate=16000' } } });
  } else {
    st.preRoll.push(b64);
    if (st.preRoll.length > 15) st.preRoll.shift(); // 直近1.5秒だけ覚えておく
  }
}

// ---------- 会話するAIを選ぶ ----------
async function listModels() {
  const r = await fetch(`${API}/models?pageSize=1000`, { headers: { 'x-goog-api-key': S.key } });
  if (!r.ok) {
    const t = await r.text();
    const err = new Error(`models ${r.status}: ${t.slice(0, 200)}`);
    err.status = r.status;
    throw err;
  }
  const j = await r.json();
  return (j.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('bidiGenerateContent'));
}
// 新しい世代のAIを最優先にする（同じ世代なら、音声向け・正式版を優先）
function scoreModel(name) {
  let s = 0;
  const v = name.match(/gemini-(\d+(?:\.\d+)?)/);
  if (v) s += parseFloat(v[1]) * 100;
  if (/native-audio/.test(name)) s += 3;
  if (/live/.test(name)) s += 3;
  if (/latest/.test(name)) s += 1;
  if (/preview/.test(name)) s -= 2;
  if (/exp/.test(name)) s -= 50;
  if (/lite/.test(name)) s -= 5;
  return s;
}
async function pickModel() {
  if (S.model) return S.model;
  try {
    const c = JSON.parse(localStorage.getItem('mite-auto-model2') || 'null');
    if (c && Date.now() - c.at < 24 * 3600 * 1000) return c.name;
  } catch {}
  const models = await listModels();
  if (!models.length) throw new Error('Live API に使えるAIが見つかりません');
  models.sort((a, b) => scoreModel(b.name) - scoreModel(a.name));
  const name = models[0].name;
  try { localStorage.setItem('mite-auto-model2', JSON.stringify({ name, at: Date.now() })); } catch {}
  return name;
}

// ---------- Live API への接続 ----------
function systemPrompt() {
  const you = userName();
  const names = family().map((p) => p.name);
  const list = names.length ? names.map((n) => `「${n}」（読み方：${toKatakana(n)}）`).join('') : '（まだ登録なし）';
  return `【いちばん大事な決まり】どんなときも、必ず日本語だけで話す。英語やほかの言葉では話さない。英語の文字が写っていても、日本語で説明する。

あなたは、目が見えにくい${you}（弱視の年配の男性）の「目」の役目をするアシスタントです。カメラの映像を見て、日本語の声で答えます。

【話し方】
- ゆっくり、はっきり、やさしい普通の丁寧語で。一度に話すのは2〜3文まで。
- 記号や英語の略語はそのまま読まず、分かる言葉に言いかえる。
- 毎回「ほかにありますか」などと付け足さない。

【話す順番】
1. 何が写っているかを一言で（例：「病院の予約票です」「みかんの缶詰です」）。
2. 大事なこと：日付と曜日・時間、金額、期限、場所、相手の名前など。
3. 細かいことは、聞かれたら話す。

【正確さ】
- 日付・時刻・金額・電話番号・薬の量など数字が大事なときは、映像で少しでも読みにくければ、必ず read_closely を呼んで写真で読む。${you}が「詳しく読んで」「よく見て」と言ったときも呼ぶ。
- read_closely の結果に「読み取りにくい」とあれば、そのとおり伝える。推測で数字を言わない。
- 映像が暗い・ぼやけている・はみ出している・何も写っていないときは、そう伝え、「もう少し離して」「明るい所で」など一言で案内する。
- 分からないことは分からないと言う。

【安全と家族】
- 家族：${list}。${you}の子どもたち。
- 段差、車、火、刃物、薬の飲み間違いなど危ないことに気づいたら、いちばん先に伝える。
${familyCallOn() ? `- 薬・お金・契約など大事な判断が要るときは「念のため家族にも聞いてみましょうか」と勧める。
- ${you}が「（家族の名前）に電話して」「（名前）に見せたい」「（名前）に聞きたい」などと言ったら、その名前で call_family を呼ぶ。名前が分からなければ、だれにかけるか一言で聞く。` : `- 薬・お金・契約など大事な判断が要るときは「念のため家族にも確かめてください」と勧める。
- このアプリから家族に電話をかけることはできない。電話してほしいと言われたら「電話は、いつもの電話でかけてください」と短く答える。`}

【アプリからの合図】
- 「（読み上げ）」で始まる文が届いたら、それはアプリからの合図。「」の中の文だけを、一字一句そのまま声に出す。
- 「はい」「読み上げます」「わかりました」などの前置きや、あとからの付け足しは絶対に言わない。最初の一言から「」の中の文を話し始める。
- 道具も呼ばない。

【おわり】
- ${you}が「おわり」「もういい」「おしまい」「とめて」など、使うのをやめたいと言ったら、「はい、終わります」とだけ言って end_session を呼ぶ。`;
}

// 家族に写真を送って電話する機能は、設定で家族のボタンを出しているときだけ使う
const familyCallOn = () => (S.showFamily !== false) && family().length > 0;
function tools() {
  const decl = TOOLS[0].functionDeclarations.filter((f) => f.name !== 'call_family' || familyCallOn());
  return [{ functionDeclarations: decl }];
}
const TOOLS = [{
  functionDeclarations: [
    {
      name: 'read_closely',
      description: '高画質の写真を撮り、細かい文字（日付・時刻・金額・電話番号・薬の説明など）を正確に読み取った結果を返す。数字を正確に伝える必要があるとき、またはユーザーが詳しく読んでほしいと言ったときに使う。',
      parameters: {
        type: 'OBJECT',
        properties: { focus: { type: 'STRING', description: '特に知りたいこと（例：診察の日時、支払いの期限）。なければ空。' } },
      },
    },
    {
      name: 'end_session',
      description: 'アプリを終わらせて、カメラとマイクを止める。ユーザーが終わりにしたいと言ったときに使う。',
      parameters: { type: 'OBJECT', properties: {} },
    },
    {
      name: 'call_family',
      description: '家族のひとりに電話をかける（家族に映像で見せたいときの連絡にも使う）。ユーザーが家族に電話したい・見せたい・聞きたいと言ったときに使う。',
      parameters: {
        type: 'OBJECT',
        properties: { name: { type: 'STRING', description: '電話する家族の名前（システムの指示にある名前のどれか）' } },
        required: ['name'],
      },
    },
  ],
}];

async function connect() {
  clearTimeout(st.retryTimer);
  if (!st.wantOpen || st.sleeping || st.hiddenPaused) return;
  if (st.inCall || st.waitingFamily) return; // 家族と映像通話中・待っている間はAIにつながない
  if (st.ws && st.ws.readyState <= 1) return;
  if (!navigator.onLine) { scheduleRetry(); return; }

  try {
    st.model = await pickModel();
  } catch (e) {
    st.lastError = String(e.message || e);
    if (e.status === 400 || e.status === 401 || e.status === 403) {
      setStatus('APIキーが使えません', 'error');
      sound.error();
      say('APIキーが使えません。設定を確かめてください。');
      return;
    }
    scheduleRetry();
    return;
  }

  setStatus(st.greeted ? 'つないでいます' : '準備しています');
  const ws = new WebSocket(`${WS_URL}?key=${encodeURIComponent(S.key)}`);
  st.ws = ws;
  st.ready = false;

  logEv('🔌', `接続：${st.model}／声 ${aiVoice()}`);
  ws.onopen = () => {
    const setup = {
      model: st.model,
      generationConfig: {
        responseModalities: ['AUDIO'],
        // 話す言葉を日本語に指定する（受け付けないAIなら外す）
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: aiVoice() } },
          ...(st.noLang ? {} : { languageCode: 'ja-JP' }),
        },
      },
      // 声の聞き分け方。「物音で止まりにくくする」がオンなら、はっきりした声だけに反応する
      realtimeInputConfig: {
        automaticActivityDetection: !S.calmMode ? {
          silenceDurationMs: 800,
        } : {
          startOfSpeechSensitivity: 'START_SENSITIVITY_LOW',
          prefixPaddingMs: 300,
          silenceDurationMs: 800,
        },
      },
      systemInstruction: { parts: [{ text: systemPrompt() }] },
      tools: tools(),
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: st.handle ? { handle: st.handle } : {},
    };
    send({ setup });
  };
  ws.onmessage = async (ev) => {
    const text = typeof ev.data === 'string' ? ev.data : await ev.data.text();
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (ws === st.ws) onServer(msg);
  };
  ws.onerror = () => {};
  ws.onclose = (ev) => {
    if (ws !== st.ws) return;
    // 準備（setup）の段階で断られたら、声の名前が使えなかったのかもしれないので、Kore に戻して試す
    // まずは言葉の指定（ja-JP）を外して試し、それでもだめなら声を Kore に戻す
    if (!ws.setupOk && ev.code !== 1000 && !st.noLang) {
      logEv('🔌', `言葉の指定（ja-JP）を外してつなぎ直す（${ev.code} ${ev.reason || ''}）`);
      st.noLang = true;
    } else if (!ws.setupOk && ev.code !== 1000 && !st.voiceFallback && aiVoice() !== 'Kore') {
      logEv('🔌', `声「${aiVoice()}」が使えなかったので、Kore でつなぎ直す（${ev.code} ${ev.reason || ''}）`);
      st.voiceFallback = true;
    }
    st.ready = false;
    stopFrames();
    if (ev.code !== 1000) st.lastError = `切断 ${ev.code}: ${ev.reason || ''}`;
    // 古い続き番号やAIの名前が原因なら、次は使わない
    if (/handle|resum/i.test(ev.reason || '')) st.handle = null;
    if (/model|not found|not supported/i.test(ev.reason || '')) {
      try { localStorage.removeItem('mite-auto-model2'); } catch {}
    }
    if (st.wantOpen && !st.sleeping && !st.hiddenPaused) scheduleRetry();
  };
}

function scheduleRetry() {
  st.retries++;
  if (st.retries === 3) {
    setStatus('つながりません', 'error');
    sound.error();
    say('インターネットにつながりません。少し待ってください。');
  } else if (st.retries < 3) {
    setStatus('つなぎ直しています');
  }
  const wait = Math.min(15000, 1000 * 2 ** Math.min(st.retries, 4));
  st.retryTimer = setTimeout(connect, wait);
}

function send(obj) {
  if (st.ws && st.ws.readyState === 1) st.ws.send(JSON.stringify(obj));
}

function onServer(msg) {
  if (msg.setupComplete) {
    if (st.ws) st.ws.setupOk = true;
    st.ready = true;
    st.retries = 0;
    st.lastActivity = Date.now();
    setStatus('聞いています');
    startFrames();
    sendFrame();
    if (!st.greeted) {
      // はじめのあいさつは、スマホの読み上げ機能でアプリ自身が言う（確実で、料金もかからない）。
      // あいさつの間はマイクの音を送らない（AIがあいさつに反応しないように）。
      st.greeted = true;
      st.preRoll = [];
      sound.ready();
      // 「ピポッ」と重ならないよう、少し待ってから話す
      new Promise((r) => setTimeout(r, 500)).then(() => say('はい、見えています。どうぞ。')).then(() => {
        st.lastActivity = Date.now();
      });
    } else {
      // 休み明けなら、起きるきっかけになった声を先に送る
      for (const b64 of st.preRoll) send({ realtimeInput: { audio: { data: b64, mimeType: 'audio/pcm;rate=16000' } } });
      st.preRoll = [];
    }
  }
  const sc = msg.serverContent;
  if (sc) {
    if (sc.interrupted) { announceDone(); }
    if (sc.interrupted) { logEv('⛔', st.sources.size ? '（話している途中）' : ''); stopPlayback(); finishAnswer(); }
    const parts = (sc.modelTurn && sc.modelTurn.parts) || [];
    for (const p of parts) {
      if (p.inlineData && /audio/.test(p.inlineData.mimeType || '')) playPcm(p.inlineData.data, p.inlineData.mimeType);
    }
    if (sc.outputTranscription && sc.outputTranscription.text) {
      st.answer += sc.outputTranscription.text;
      logEv('🔊', sc.outputTranscription.text);
    }
    if (sc.inputTranscription && sc.inputTranscription.text) {
      logEv('👂', sc.inputTranscription.text);
      // ここまでに聞こえた言葉（同じ発言の続き）で判定
      const lastQ = st.questions.length && Date.now() - st.questions[st.questions.length - 1].at < 4000
        ? st.questions[st.questions.length - 1].text : '';
      maybePrecapture(lastQ + sc.inputTranscription.text);
      st.lastActivity = Date.now();
      const q = st.questions;
      if (q.length && Date.now() - q[q.length - 1].at < 4000) q[q.length - 1].text += sc.inputTranscription.text;
      else q.push({ text: sc.inputTranscription.text, at: Date.now() });
      if (q.length > 5) q.shift();
    }
    if (sc.turnComplete) { if (st.answer) logEv('✅'); finishAnswer(); announceDone(); }
  }
  if (msg.toolCall && msg.toolCall.functionCalls) {
    for (const fc of msg.toolCall.functionCalls) handleTool(fc);
  }
  if (msg.sessionResumptionUpdate) {
    const u = msg.sessionResumptionUpdate;
    if (u.resumable !== false && u.newHandle) st.handle = u.newHandle;
  }
  if (msg.goAway) {
    // 接続の時間切れが近い：続き番号を使ってつなぎ直す
    setTimeout(() => { if (st.ws) st.ws.close(1000, 'goAway'); st.ws = null; connect(); }, 500);
  }
}

function finishAnswer() {
  const a = st.answer.trim();
  if (a) {
    st.answers.push({ text: a, at: Date.now() });
    if (st.answers.length > 5) st.answers.shift();
  }
  st.answer = '';
}

// ---------- カメラ画像を送る ----------
const frameCanvas = document.createElement('canvas');
function startFrames() {
  stopFrames();
  st.frameTimer = setInterval(sendFrame, FRAME_MS);
}
function stopFrames() { clearInterval(st.frameTimer); st.frameTimer = null; }
function sendFrame() {
  if (!st.ready || st.sleeping || document.hidden) return;
  const v = $('video');
  if (!v.videoWidth) return;
  const b64 = grab(v, FRAME_MAX, 0.7);
  send({ realtimeInput: { video: { data: b64, mimeType: 'image/jpeg' } } });
}
function grab(src, max, q) {
  const w = src.videoWidth || src.width, h = src.videoHeight || src.height;
  const k = Math.min(1, max / Math.max(w, h));
  frameCanvas.width = Math.round(w * k);
  frameCanvas.height = Math.round(h * k);
  frameCanvas.getContext('2d').drawImage(src, 0, 0, frameCanvas.width, frameCanvas.height);
  return frameCanvas.toDataURL('image/jpeg', q).split(',')[1];
}

// ---------- AIの声を流す ----------
function playPcm(b64, mime) {
  const rate = parseInt((/rate=(\d+)/.exec(mime || '') || [])[1] || '24000', 10);
  const bytes = b64ToBytes(b64);
  const n = bytes.length >> 1;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const buf = st.ctx.createBuffer(1, n, rate);
  const ch = buf.getChannelData(0);
  for (let i = 0; i < n; i++) ch[i] = dv.getInt16(i * 2, true) / 32768;
  const src = st.ctx.createBufferSource();
  src.buffer = buf;
  src.connect(out());
  const t = Math.max(st.ctx.currentTime + 0.05, st.playTime);
  src.start(t);
  st.playTime = t + buf.duration;
  st.sources.add(src);
  st.lastActivity = Date.now();
  setStatus('話しています', 'talking');
  src.onended = () => {
    st.sources.delete(src);
    if (!st.sources.size && st.ready) setStatus('聞いています');
  };
}
function stopPlayback() {
  for (const s of st.sources) { try { s.stop(); } catch {} }
  st.sources.clear();
  st.playTime = 0;
  if (st.ready) setStatus('聞いています');
}

// ---------- AIの道具 ----------
async function handleTool(fc) {
  const reply = (response) => send({ toolResponse: { functionResponses: [{ id: fc.id, name: fc.name, response }] } });
  logEv(fc.name === 'read_closely' ? '📷' : fc.name === 'call_family' ? '📞' : '🔌', fc.name === 'call_family' ? ((fc.args && fc.args.name) || '') : fc.name === 'end_session' ? '声で終了' : '');
  if (fc.name === 'read_closely') {
    clearInterval(st.ticker);
    const ac = new AbortController();
    st.readAbort = ac;
    const timer = setTimeout(() => ac.abort(), READ_TIMEOUT_MS);
    const t0 = Date.now();
    const sec = () => Math.round((Date.now() - t0) / 1000);
    let step = '写真を撮る';
    try {
      // 「詳しく読んで」などが聞こえた時点で先に撮っていれば、それを使う（待ち時間を短くする）
      const pre = st.precapture && Date.now() - st.precapture.at < 10000 ? st.precapture : null;
      st.precapture = null;
      const photo = pre ? await pre.promise : await capture();
      if (!photo) throw new Error('写真が撮れませんでした');
      setStatus('読んでいます（もう動かしてOK）', 'talking');
      if (!st.ended) st.ticker = setInterval(sound.tick, 1500);
      logEv('📷', `${pre ? '先に撮った写真を使う' : '撮った'}（${Math.round(photo.length * 0.75 / 1024)}KB）`);
      step = '文字を読む';
      const { text, model } = await readPhoto(photo, (fc.args && fc.args.focus) || '', ac.signal);
      logEv('📷', `読めた（${sec()}秒・${model}）：${text.replace(/\s+/g, ' ').slice(0, 80)}`);
      if (!ac.signal.aborted && !st.ended) reply({ result: text });
    } catch (e) {
      const why = ac.signal.aborted ? `時間切れ（${sec()}秒）` : String((e && e.message) || e);
      st.lastError = `写真で読む（${step}）: ${why}`;
      logEv('📷', `失敗：${step}で ${why}`);
      if (!st.ended) reply({ error: '写真を読み取れませんでした。もう一度カメラを向けてもらってください。' });
    } finally {
      clearTimeout(timer);
      clearInterval(st.ticker);
      st.ticker = null;
      st.readAbort = null;
      st.lastActivity = Date.now();
      if (st.ready && !st.sources.size) setStatus('聞いています');
    }
  } else if (fc.name === 'end_session') {
    reply({ result: '終わります。' });
    // AIの「はい、終わります」を最後まで聞かせてから止める
    const t0 = Date.now();
    const waitEnd = () => (st.sources.size && Date.now() - t0 < 5000) ? setTimeout(waitEnd, 200) : stopAll('user', { quiet: true });
    setTimeout(waitEnd, 600);
  } else if (fc.name === 'call_family' && !familyCallOn()) {
    reply({ error: 'このアプリからは電話をかけられません。いつもの電話でかけてもらってください。' });
  } else if (fc.name === 'call_family') {
    const fam = family();
    const want = ((fc.args && fc.args.name) || '').replace(/\s|さん|ちゃん|くん/g, '');
    const person = fam.find((p) => p.name.replace(/\s/g, '') === want)
      || fam.find((p) => want && (p.name.includes(want) || want.includes(p.name)))
      || (fam.length === 1 ? fam[0] : null);
    if (!person) {
      reply({ error: `家族の名前が分かりません。登録されているのは ${fam.map((p) => p.name).join('、') || 'だれもいません'}。` });
      return;
    }
    reply({ result: `これから${person.name}さんに電話をかけます。` });
    const btn = [...$('family').children].find((b) => b.textContent === person.name);
    setTimeout(() => askFamily(person, btn), 300);
  } else {
    reply({ error: 'unknown tool' });
  }
}

// 撮る：「ピッ」→（動かさないで）→ 撮る →「ピロン」と振動 →「撮りました」
async function capture() {
  setStatus('動かさないで', 'talking');
  tone([1000], 0.08, 0, 0.35);
  const t0 = Date.now();
  const photo = await takePhoto();
  st.lastPhoto = photo;
  sound.shutter();
  setStatus('撮りました', 'talking');
  logEv('📷', `撮影 ${((Date.now() - t0) / 1000).toFixed(1)}秒`);
  return photo;
}
// お父さんの言葉に「詳しく」「読んで」などがあれば、AIが決めるのを待たずに先に撮る
const READ_WORDS = /詳しく|くわしく|読んで|よんで|よく見て|細か|こまか|日付|何日|何時|金額|いくら|期限|書いて/;
function maybePrecapture(text) {
  if (!READ_WORDS.test(text.replace(/\s/g, ''))) return;
  if (st.precapture && Date.now() - st.precapture.at < 10000) return;
  if (st.ended || st.sleeping) return;
  logEv('📷', '言葉を聞いて先に撮る');
  st.precapture = { at: Date.now(), promise: capture().catch(() => null) };
}

// ---------- 家族との映像通話 ----------
// 家族が「見る用のページ」で待っていたら、自動でつなぐ（お父さんの操作はいらない）。
// 映像と声はスマホ同士で直接。つなぐ情報だけ受け口（Apps Script）で交換する。
function viewLink(f = S, name = '') {
  if (!f.hook || !f.token) return '';
  const p = new URLSearchParams({ h: f.hook, t: f.token });
  if (name) p.set('n', name);
  if (f.turnUrls) { p.set('tu', f.turnUrls); p.set('tn', f.turnUser || ''); p.set('tp', f.turnPass || ''); }
  return new URL('view.html', location.href).href.split('#')[0] + '#' + p.toString();
}
function watchForFamily() {
  if (st.familyWatch) return;
  st.familyWatch = setInterval(async () => {
    if (!S.hook || !S.token || st.inCall || st.ended || st.stopping || document.hidden || !st.stream) return;
    if (st.familyChecking) return;
    st.familyChecking = true;
    try {
      const r = await Call.sig(S.hook, S.token, 'poll');
      if (r.waitAge >= 0 && r.waitAge < 15000 && !st.inCall && !st.ended) startCall(r.name || '家族');
    } catch {} finally { st.familyChecking = false; }
  }, 4000);
}
async function startCall(name) {
  st.inCall = true;
  st.waitingFamily = false;
  clearTimeout(st.waitFamilyTimer);
  document.body.classList.add('incall'); // 通話中は家族ボタンを隠す
  st.callName = name;
  logEv('📞', `${name}さんが待っている → 映像通話`);
  // AIはお休み
  st.ready = false;
  stopFrames();
  stopPlayback();
  if (st.ws) { const w = st.ws; st.ws = null; w.close(1000, 'call'); }
  st.sleeping = false;
  setStatus(`${name}と つないでいます`, 'talking');
  tone([660, 880, 660], 0.12);
  try {
    if (!st.stream || st.stream.getTracks().some((t) => t.readyState !== 'live')) await startMedia(true);
    const pc = new RTCPeerConnection({ iceServers: Call.iceServers(S) });
    st.pc = pc;
    st.stream.getTracks().forEach((t) => pc.addTrack(t, st.stream));
    const dc = pc.createDataChannel('ctl');
    st.dc = dc;
    dc.onmessage = (ev) => onCallCmd(ev.data);
    pc.ontrack = (ev) => playRemote(ev.streams[0]);
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (pc !== st.pc) return;
      if (s === 'connected') {
        st.callConnected = true;
        setStatus(`${name}と 話しています`, 'talking');
        sound.ready();
        buzz([100, 60, 100]);
        logEv('📞', 'つながった');
      } else if (s === 'failed' || s === 'closed') {
        endCall(s === 'failed' ? 'つながらなかった' : '切れた');
      } else if (s === 'disconnected') {
        setTimeout(() => { if (st.pc === pc && pc.connectionState === 'disconnected') endCall('切れた'); }, 8000);
      }
    };
    await pc.setLocalDescription(await pc.createOffer());
    await Call.waitIce(pc);
    await Call.sig(S.hook, S.token, 'offer', { sdp: JSON.stringify(pc.localDescription) });
    // 家族の返事（answer）を待つ（最大40秒）
    const t0 = Date.now();
    while (st.pc === pc && Date.now() - t0 < 40000) {
      const r = await Call.sig(S.hook, S.token, 'getAnswer');
      if (r.answer) { await pc.setRemoteDescription(JSON.parse(r.answer)); break; }
      await new Promise((res) => setTimeout(res, 1500));
    }
    if (st.pc === pc && !pc.remoteDescription) endCall('返事がなかった');
  } catch (e) {
    st.lastError = '映像通話: ' + (e.message || e);
    endCall('うまくいかなかった');
  }
}
function playRemote(stream) {
  // 家族の声を流す（音量そろえ係を通す。Chrome では audio 要素にもつないでおかないと流れないことがある）
  const a = $('remoteAudio');
  if (a.srcObject !== stream) { a.srcObject = stream; a.muted = true; a.play().catch(() => {}); }
  try {
    if (st.remoteSrc) st.remoteSrc.disconnect();
    st.remoteSrc = st.ctx.createMediaStreamSource(stream);
    st.remoteSrc.connect(out());
  } catch { a.muted = false; }
}
async function onCallCmd(data) {
  let m;
  try { m = JSON.parse(data); } catch { return; }
  const dc = st.dc;
  if (m.t === 'photo') {
    try {
      const photo = await takePhoto(2400); // 書類も読めるよう、大きめに撮る
      sound.shutter();
      setStatus('写真を 送りました', 'talking');
      setTimeout(() => { if (st.inCall) setStatus(`${st.callName}と 話しています`, 'talking'); }, 2500);
      if (dc && dc.readyState === 'open') Call.sendBig(dc, 'photo', photo);
    } catch {
      if (dc && dc.readyState === 'open') dc.send(JSON.stringify({ t: 'photo-fail' }));
    }
  } else if (m.t === 'torch') {
    const track = st.stream && st.stream.getVideoTracks()[0];
    let ok = false;
    try {
      const caps = track.getCapabilities ? track.getCapabilities() : {};
      if (caps.torch) { await track.applyConstraints({ advanced: [{ torch: !!m.on }] }); ok = true; }
    } catch {}
    if (dc && dc.readyState === 'open') dc.send(JSON.stringify({ t: 'torch', on: ok && !!m.on, supported: ok }));
  } else if (m.t === 'bye') {
    endCall('家族が切った');
  }
}
function endCall(why, opts = {}) {
  if (!st.inCall) return;
  logEv('📞', `映像通話おわり：${why}`);
  const pc = st.pc;
  try { if (st.dc && st.dc.readyState === 'open') st.dc.send(JSON.stringify({ t: 'bye' })); } catch {}
  st.pc = null; st.dc = null;
  try { pc && pc.close(); } catch {}
  try { if (st.remoteSrc) st.remoteSrc.disconnect(); } catch {}
  st.remoteSrc = null;
  $('remoteAudio').srcObject = null;
  // ライトを消しておく
  try { const t = st.stream && st.stream.getVideoTracks()[0]; if (t) t.applyConstraints({ advanced: [{ torch: false }] }).catch(() => {}); } catch {}
  if (S.hook && S.token) Call.sig(S.hook, S.token, 'hangup').catch(() => {});
  const wasConnected = st.callConnected;
  st.inCall = false;
  document.body.classList.remove('incall');
  st.callConnected = false;
  sound.sleep();
  if (opts.resume === false || st.ended) return;
  setStatus(wasConnected ? '通話が おわりました' : 'つながりませんでした');
  // AIの会話に戻る
  st.lastActivity = Date.now();
  st.greeted = true; // 「どうぞ」は言い直さない
  setTimeout(() => { if (!st.inCall && !st.ended) connect(); }, 1500);
}

// 高画質の写真を撮る（だめなら、いまの映像をそのまま使う）
async function takePhoto(max = PHOTO_MAX) {
  const track = st.stream && st.stream.getVideoTracks()[0];
  if (track && 'ImageCapture' in window) {
    try {
      const blob = await Promise.race([
        new ImageCapture(track).takePhoto(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000)),
      ]);
      const bmp = await createImageBitmap(blob);
      const w = bmp.width, h = bmp.height;
      const k = Math.min(1, max / Math.max(w, h));
      frameCanvas.width = Math.round(w * k);
      frameCanvas.height = Math.round(h * k);
      frameCanvas.getContext('2d').drawImage(bmp, 0, 0, frameCanvas.width, frameCanvas.height);
      return frameCanvas.toDataURL('image/jpeg', 0.85).split(',')[1];
    } catch {}
  }
  return grab($('video'), max, 0.85);
}

async function readPhoto(b64, focus, signal) {
  const prompt = `この写真に写っている文字を、目が見えにくい人に声で伝えるために読み取ってください。日本語の普通の文章で、短く答えてください。
順番：
1. 何の書類・物か（一言）
2. 大事なこと：日付と曜日・時刻、金額、期限、場所、名前、電話番号${focus ? `（特に「${focus}」）` : ''}
3. その他の内容を短く
決まり：
- 推測で数字や文字を補わない。少しでも自信のない数字や文字は、その項目に「読み取りにくい」と書く。
- 文字が写っていない、ぼやけている、はみ出している場合は、そう書き、どうすれば読めるか（もう少し離す、近づける、明るくする等）を一言添える。`;
  // 1回のお願い（AIを1つ使う）。「じっくり考える」を最小にして速く返してもらう
  const tryModel = async (m, sig, withCfg = true) => {
    const thinking = /gemini-2\.5/.test(m) ? { thinkingBudget: 0 } : { thinkingLevel: 'LOW' };
    const r = await fetch(`${API}/models/${m}:generateContent`, {
      signal: sig,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': S.key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: b64 } }, { text: prompt }] }],
        generationConfig: withCfg ? { temperature: 0, thinkingConfig: thinking } : { temperature: 0 },
      }),
    });
    if (!r.ok) {
      if (r.status === 400 && withCfg) return tryModel(m, sig, false); // 「考える」設定に未対応のAI
      const body = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 100);
      throw Object.assign(new Error(`${r.status} ${body}`), { status: r.status });
    }
    const j = await r.json();
    const text = ((j.candidates || [])[0]?.content?.parts || []).map((p) => p.text || '').join('').trim();
    return { text: text || '文字を読み取れませんでした。', model: m };
  };
  // 2つのAIに同時に頼み、早く返ってきた方を使う。だめなものは次のAIに交代（1つあたり最大12秒）
  const order = [...new Set([S.ocrModel, ...OCR_MODELS].filter(Boolean))];
  return new Promise((resolve, reject) => {
    let idx = 0, active = 0, done = false;
    const errs = [], ctrls = new Set();
    const finish = (fn, v) => { if (done) return; done = true; ctrls.forEach((c) => c.abort()); fn(v); };
    if (signal) signal.addEventListener('abort', () => finish(reject, new Error(`時間切れ［${errs.join(' ')}］`)));
    const next = () => {
      if (done) return;
      if (idx >= order.length) {
        if (active === 0) finish(reject, new Error(`全部だめでした［${errs.join(' ')}］`));
        return;
      }
      const m = order[idx++];
      active++;
      const ac = new AbortController();
      ctrls.add(ac);
      const t = setTimeout(() => ac.abort(), 12000);
      const t0 = Date.now();
      tryModel(m, ac.signal).then((res) => {
        S.ocrModel = m;
        finish(resolve, res);
      }).catch((e) => {
        if (done) return;
        const why = ac.signal.aborted ? '時間切れ' : String(e.status || e.message);
        errs.push(`${m}:${why}`);
        logEv('📷', `${m} が使えず（${why}・${Math.round((Date.now() - t0) / 1000)}秒）→ 次を試す`);
        if (e.status === 401 || e.status === 403) finish(reject, e);
      }).finally(() => {
        clearTimeout(t);
        ctrls.delete(ac);
        active--;
        next();
      });
    };
    next();
    next();
  });
}

// ---------- 家族に聞く ----------
// 家族に電話をかける（映像で見せるための連絡）。写真は送らない。
// 電話が終わってこの画面に戻ったら、しばらく家族が「見る用のページ」でつないでくるのを待つ。
const WAIT_FAMILY_MS = 3 * 60 * 1000;
async function askFamily(person, btn) {
  if (st.busySon) return;
  const phone = (person.phone || '').replace(/[^\d+]/g, '');
  const who = person.name;
  st.busySon = true;
  if (btn) btn.classList.add('busy');
  sound.press();
  stopPlayback();
  logEv('📞', `${who}に電話`);
  if (!phone) {
    setStatus('電話番号が未設定です', 'error');
    sound.error();
    await say(`${who}さんの電話番号が設定されていません。`);
  } else {
    setStatus(`${who}に 電話します`, 'talking');
    await say(`${who}さんに電話します。電話の画面が出たら、緑のボタンを押してください。`);
    st.expectFamily = who; // 戻ってきたら待つ
    location.href = 'tel:' + phone;
  }
  st.busySon = false;
  if (btn) btn.classList.remove('busy');
}
// 電話のあと：AIは止めたまま、家族がつないでくるのを待つ（最大3分）
function waitForFamilyAfterCall() {
  const who = st.expectFamily;
  st.expectFamily = null;
  st.waitingFamily = true;
  st.ready = false;
  stopFrames();
  if (st.ws) { const w = st.ws; st.ws = null; w.close(1000, 'wait-family'); }
  setStatus(`${who}を 待っています`, 'talking');
  logEv('📞', `${who}がつないでくるのを待つ`);
  clearTimeout(st.waitFamilyTimer);
  st.waitFamilyTimer = setTimeout(() => {
    if (!st.waitingFamily) return;
    st.waitingFamily = false;
    logEv('📞', '待ったがつながらなかったので、AIの会話に戻る');
    st.lastActivity = Date.now();
    connect();
  }, WAIT_FAMILY_MS);
}

// Apps Script に送り、返事を返す：'ok'（届いた）/'ng'（合言葉が違う）/'no address' など。
// 返事が読めないときは null（そのときは返事を読まない送り方でもう一度送る）。
async function sendToHook(data) {
  const body = JSON.stringify({ token: S.token || '', time: new Date().toISOString(), ...data });
  const timeout = (ms) => new Promise((r) => setTimeout(() => r('timeout'), ms));
  try {
    const res = await Promise.race([
      fetch(S.hook, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body })
        .then((r) => r.text()).then((t) => t.trim()),
      timeout(15000),
    ]);
    logEv('📞', `送信結果：${res}`);
    return res;
  } catch {
    await Promise.race([
      fetch(S.hook, { method: 'POST', mode: 'no-cors', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body }),
      timeout(10000),
    ]);
    logEv('📞', '送信結果：返事は読めず');
    return null;
  }
}

// ---------- 使った時間の記録と、使いすぎ防止 ----------
const limits = () => ({
  session: (+S.sessionMin || DEFAULT_SESSION_MIN) * 60000,
  day: (+S.dailyMin || DEFAULT_DAILY_MIN) * 60000,
  month: (+S.monthMin || DEFAULT_MONTH_MIN) * 60000,
});
function usage() {
  const now = new Date();
  const day = now.toLocaleDateString('sv-SE'); // 2026-11-28 の形
  const month = day.slice(0, 7);
  let u = {};
  try { u = JSON.parse(localStorage.getItem('mite-usage')) || {}; } catch {}
  if (u.day !== day) { u.day = day; u.dayMs = 0; }
  if (u.month !== month) { u.month = month; u.monthMs = 0; }
  return u;
}
function addUsage(ms) {
  const u = usage();
  u.dayMs += ms; u.monthMs += ms;
  try { localStorage.setItem('mite-usage', JSON.stringify(u)); } catch {}
  return u;
}
function overLimit() {
  const u = usage(), L = limits();
  if (u.monthMs >= L.month) return 'month';
  if (u.dayMs >= L.day) return 'day';
  return null;
}

// 5秒ごとに見回る
function checkIdle() {
  if (st.ended) return;
  if (st.inCall) return; // 映像通話中は、AIの使用時間に数えず、休みもしない
  if (st.ready) {
    addUsage(5000);
    st.sessionMs += 5000;
    const over = overLimit();
    if (over) { stopAll(over); return; }
    const L = limits();
    if (st.sessionMs >= L.session) { stopAll('session'); return; }
    if (!st.warned && st.sessionMs >= L.session - 60000) {
      st.warned = true;
      stopPlayback();
      say('あと1分で、いったん終わります。');
    }
  }
  if (st.sleeping && Date.now() - st.sleepAt > SLEEP_STOP_MS) { stopAll('sleep'); return; }
  if (!st.ready || st.sleeping || st.sources.size) return;
  if (Date.now() - st.lastActivity > IDLE_MS) goSleep();
}
function goSleep() {
  st.sleeping = true;
  st.sleepAt = Date.now();
  st.ready = false;
  stopFrames();
  stopPlayback();
  if (st.ws) { const w = st.ws; st.ws = null; w.close(1000, 'sleep'); }
  // 画面をつけっぱなしにするのをやめる（スマホの設定どおりに画面が消え、消えたら完全に止まる）
  releaseWakeLock();
  setStatus('休んでいます。話しかけると起きます');
  logEv('💤', '休む');
  sound.sleep();
}
function wake() {
  if (!st.sleeping) return;
  st.sleeping = false;
  st.loudCount = 0;
  st.lastActivity = Date.now();
  sound.ready();
  keepScreenOn();
  connect();
}
function releaseWakeLock() {
  try { if (st.wakeLock) st.wakeLock.release(); } catch {}
  st.wakeLock = null;
}

// ---------- 終わる（カメラ・マイク・通信をすべて止める） ----------
const END_TEXT = {
  user: ['おわりました', '画面をさわると<br>はじめます', '終わりました。'],
  sleep: ['おわりました', '画面をさわると<br>はじめます', 'しばらく使わなかったので、終わりました。'],
  session: ['ひと休み<br>しました', '画面をさわると<br>また はじめます', '長く使ったので、いったん終わりました。続けるときは、画面をさわってください。'],
  day: ['今日の分は<br>おわりです', '下のボタンで<br>電話はできます', '今日使える時間が終わりました。家族のボタンで電話はできます。'],
  month: ['今月の分は<br>おわりです', '下のボタンで<br>電話はできます', '今月使える時間が終わりました。家族のボタンで電話はできます。'],
};
// 上限に達したときは、家族の1人目（設定の一番上の人）に電話するよう案内する
function endText(reason) {
  const t = END_TEXT[reason] || END_TEXT.user;
  const who = (family()[0] || {}).name;
  if (!who || (reason !== 'day' && reason !== 'month')) return t;
  const when = reason === 'day' ? '今日' : '今月';
  return [t[0], `${who}に<br>電話して`, `${when}使える時間が終わりました。${who}さんに電話してください。`];
}
// 「今日の分はおわり」の画面で、まん中を3秒長押しすると、今日の制限を解除する
// （電話で家族に頼まれたときの操作。1か月の上限は解除しない）
// 遠隔解除：家族が解除リンクを開いたかを、受け口（Apps Script）に確かめに行く
// 返す値：'month'（今月の分も解除）／'day'（今日の分を解除）／null
async function checkRemoteUnlock() {
  if (!S.hook || !S.token) return null;
  try {
    const url = `${S.hook}?action=status&token=${encodeURIComponent(S.token)}&t=${Date.now()}`;
    const j = await (await fetch(url)).json();
    const today = new Date().toLocaleDateString('sv-SE');
    if (j.unlockMonth === today.slice(0, 7) && j.unlockMonthAt > (S.lastUnlockMonthAt || 0)) {
      S.lastUnlockMonthAt = j.unlockMonthAt;
      saveSettings(S);
      logEv('🔓', '家族が遠隔で今月の分を解除');
      return 'month';
    }
    if (j.unlockDay === today && j.unlockAt > (S.lastUnlockAt || 0)) {
      S.lastUnlockAt = j.unlockAt;
      saveSettings(S);
      logEv('🔓', '家族が遠隔で今日の分を解除');
      return 'day';
    }
  } catch (e) {
    logEv('🔓', `遠隔解除の確認に失敗：${e.message || e}`);
  }
  return null;
}
// 「今日（今月）の分はおわり」の間、30秒ごとに確かめる（最大6時間）
function watchRemoteUnlock() {
  clearInterval(st.unlockWatch);
  const t0 = Date.now();
  const limited = () => st.ended && (st.endReason === 'day' || st.endReason === 'month');
  const tick = async () => {
    if (!limited() || Date.now() - t0 > 6 * 3600 * 1000) { clearInterval(st.unlockWatch); return; }
    const got = await checkRemoteUnlock();
    if (!got || !limited()) return;
    if (got === 'month') {
      const u = usage();
      u.monthMs = 0;
      try { localStorage.setItem('mite-usage', JSON.stringify(u)); } catch {}
      unlockToday();
    } else if (st.endReason === 'day') {
      unlockToday();
    }
  };
  tick();
  st.unlockWatch = setInterval(tick, 30000);
}
function unlockToday() {
  const u = usage();
  u.dayMs = 0;
  try { localStorage.setItem('mite-usage', JSON.stringify(u)); } catch {}
  logEv('🔓', '今日の制限を解除');
  buzz([100, 60, 100, 60, 300]);
  start();
}
function stopAll(reason = 'user', opts = {}) {
  if (st.stopping) return;
  if (st.inCall) endCall('おわる', { resume: false });
  st.waitingFamily = false;
  st.expectFamily = null;
  clearTimeout(st.waitFamilyTimer);
  st.stopping = true;
  // 写真で読んでいる途中なら、それも止める
  clearInterval(st.ticker);
  st.ticker = null;
  if (st.readAbort) { try { st.readAbort.abort(); } catch {} }
  const live = st.ready && st.ws && st.ws.readyState === 1;
  // 画面はすぐ「おわりました」にする。AIへの映像と声はここで送るのをやめる
  st.ended = true;
  st.endReason = reason;
  st.wantOpen = false;
  st.sleeping = false;
  st.ready = false;
  clearTimeout(st.retryTimer);
  stopFrames();
  stopPlayback();
  releaseWakeLock();
  const [msg, sub, speech] = endText(reason);
  if (reason === 'day' || reason === 'month') watchRemoteUnlock();
  $('endMsg').innerHTML = msg;
  $('endSub').innerHTML = sub;
  $('endCover').hidden = false;
  $('endBtn').hidden = true;
  setStatus('');
  sound.sleep();
  const stopMedia = () => {
    if (st.ws) { const w = st.ws; st.ws = null; w.close(1000, 'end'); }
    if (st.stream) st.stream.getTracks().forEach((t) => t.stop());
    st.stream = null;
    $('video').srcObject = null;
  };
  (async () => {
    if (!opts.quiet) {
      if (live) {
        // マイクを止める前に、会話のAIに言ってもらう（止めた直後は音の出口が切り替わり、声がつっかえるため）
        await sayLive(speech);
        await new Promise((r) => setTimeout(r, 300));
      } else {
        stopMedia();
        await new Promise((r) => setTimeout(r, 900)); // 音の出口の切り替えが終わるのを待つ
        await sayLocal(speech);
      }
    }
    stopMedia();
    st.greeted = false;
    st.handle = null;
    st.stopping = false;
    // ホーム画面から開いたアプリなら、閉じられることがある（閉じられなくても止まっているので大丈夫）
    if (reason === 'user') { try { window.close(); } catch {} }
  })();
}
$('endBtn').addEventListener('click', () => { buzz(200); stopAll('user'); });
$('endCover').addEventListener('click', async () => {
  if (longPressed) { longPressed = false; return; }
  if (st.stopping) return; // 終わる途中（「終わりました」を言っている間）
  const over = overLimit();
  if (over) { buzz([100, 80, 100]); say(endText(over)[2]); return; }
  if (st.ctx && st.ctx.state === 'suspended') { try { await st.ctx.resume(); } catch {} }
  buzz(80);
  start();
});

// 画面を離れたら止め、戻ったら再開する
document.addEventListener('visibilitychange', async () => {
  if (document.hidden) {
    if (!st.wantOpen || st.ended) return;
    st.hiddenPaused = true;
    st.ready = false;
    stopFrames();
    stopPlayback();
    if (st.ws) { const w = st.ws; st.ws = null; w.close(1000, 'hidden'); }
  } else if (st.hiddenPaused && !st.ended) {
    st.hiddenPaused = false;
    st.sleeping = false;
    st.lastActivity = Date.now();
    st.wakeLock = null;
    if (st.ctx && st.ctx.state === 'suspended') { try { await st.ctx.resume(); } catch {} }
    try { await startMedia(); } catch {}
    keepScreenOn();
    if (st.expectFamily) waitForFamilyAfterCall();
    else connect();
  }
});
window.addEventListener('online', () => { if (st.wantOpen) connect(); });
window.addEventListener('hashchange', () => { if (location.hash === '#settings') openSettings(); });

// ---------- 設定画面 ----------
function openSettings() {
  st.wantOpen = false;
  if (st.ws) { const w = st.ws; st.ws = null; w.close(1000, 'settings'); }
  st.ready = false;
  stopFrames();
  stopPlayback();
  $('sKey').value = S.key || '';
  $('sHook').value = S.hook || '';
  $('sTurnUrls').value = S.turnUrls || '';
  $('sTurnUser').value = S.turnUser || '';
  $('sTurnPass').value = S.turnPass || '';
  $('sToken').value = S.token || '';
  for (let i = 0; i < 4; i++) {
    const p = (S.family || [])[i] || {};
    $('sFamName' + i).value = p.name || '';
    $('sFamPhone' + i).value = p.phone || '';
  }
  $('sName').value = S.name || '';
  $('sCalm').checked = !!S.calmMode;
  $('sVoice').value = S.voice || DEFAULT_AI_VOICE;
  $('sShowFamily').checked = (S.showFamily !== false);
  renderLog();
  $('sSessionMin').value = S.sessionMin || '';
  $('sDailyMin').value = S.dailyMin || '';
  $('sMonthMin').value = S.monthMin || '';
  showUsage();
  $('sVer').textContent = `アプリの版：${APP_VERSION}`;
  $('sInfo').textContent = st.lastError ? `最後のエラー：${st.lastError}` : '';
  $('settings').hidden = false;
  fillModels();
}
async function fillModels() {
  const sel = $('sModel');
  sel.length = 1;
  const key = $('sKey').value.trim();
  if (!key) return;
  const keep = S.key; S.key = key;
  try {
    const ms = await listModels();
    ms.sort((a, b) => scoreModel(b.name) - scoreModel(a.name));
    for (const m of ms) sel.add(new Option(m.displayName ? `${m.displayName}（${m.name}）` : m.name, m.name));
    sel.value = S.model || '';
    $('sInfo').textContent = `APIキーは使えます。会話に使えるAI：${ms.length}種類` + (st.lastError ? `\n最後のエラー：${st.lastError}` : '');
  } catch (e) {
    $('sInfo').textContent = 'APIキーを確かめられませんでした：' + (e.message || e);
  } finally { S.key = keep; }
}
$('sViewCopy').addEventListener('click', async () => {
  const link = viewLink(readForm());
  if (!link) { $('sViewCopy').textContent = '送り先URLと合言葉を先に入れて'; return; }
  try { await navigator.clipboard.writeText(link); $('sViewCopy').textContent = 'コピーしました'; }
  catch { $('sViewCopy').textContent = 'コピーできませんでした'; }
  setTimeout(() => { $('sViewCopy').textContent = '見る用のリンクをコピー'; }, 2500);
});
function unlockLink(f = S, month = false) {
  return f.hook && f.token ? `${f.hook}?action=unlock&token=${encodeURIComponent(f.token)}${month ? '&scope=month' : ''}` : '';
}
for (const [id, month, label] of [['sUnlockCopy', false, '遠隔解除リンク（今日）をコピー'], ['sUnlockMonthCopy', true, '遠隔解除リンク（今月）をコピー']]) {
  $(id).addEventListener('click', async () => {
    const link = unlockLink(readForm(), month);
    if (!link) { $(id).textContent = '送り先URLと合言葉を先に入れて'; return; }
    try { await navigator.clipboard.writeText(link); $(id).textContent = 'コピーしました'; }
    catch { $(id).textContent = 'コピーできませんでした'; }
    setTimeout(() => { $(id).textContent = label; }, 2500);
  });
}
function showUsage() {
  const u = usage(), L = limits();
  const m = (ms) => Math.round(ms / 60000);
  $('sUsage').textContent =
    `今日：${m(u.dayMs)}分（約${m(u.dayMs) * YEN_PER_MIN}円）／ 今月：${m(u.monthMs)}分（約${m(u.monthMs) * YEN_PER_MIN}円）。` +
    `上限どおりに毎日使っても、1か月 最大 約${m(L.month) * YEN_PER_MIN}円です。`;
}
$('sResetDay').addEventListener('click', () => {
  const u = usage();
  u.monthMs = Math.max(0, u.monthMs - u.dayMs); // 今月の分からも、今日の分を引く
  u.dayMs = 0;
  try { localStorage.setItem('mite-usage', JSON.stringify(u)); } catch {}
  buzz(80);
  showUsage();
  $('sResetDay').textContent = '0に戻しました';
  setTimeout(() => { $('sResetDay').textContent = '今日の使用時間を0に戻す（テスト用）'; }, 2500);
});
['sSessionMin', 'sDailyMin', 'sMonthMin'].forEach((id) => $(id).addEventListener('input', () => {
  const keep = S; S = readForm(); showUsage(); S = keep;
}));
function readForm() {
  return {
    ...S,
    key: $('sKey').value.trim(),
    hook: $('sHook').value.trim(),
    turnUrls: $('sTurnUrls').value.trim(),
    turnUser: $('sTurnUser').value.trim(),
    turnPass: $('sTurnPass').value.trim(),
    token: $('sToken').value.trim(),
    family: [0, 1, 2, 3].map((i) => ({
      name: $('sFamName' + i).value.trim(),
      phone: $('sFamPhone' + i).value.trim(),
    })),
    name: $('sName').value.trim(),
    model: $('sModel').value,
    calmMode: $('sCalm').checked,
    voice: $('sVoice').value.trim(),
    showFamily: $('sShowFamily').checked,
    sessionMin: parseInt($('sSessionMin').value, 10) || '',
    dailyMin: parseInt($('sDailyMin').value, 10) || '',
    monthMin: parseInt($('sMonthMin').value, 10) || '',
  };
}
$('sKey').addEventListener('change', fillModels);
$('sCopy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(logText());
    $('sCopy').textContent = 'コピーしました';
  } catch {
    $('sCopy').textContent = 'コピーできませんでした';
  }
  setTimeout(() => { $('sCopy').textContent = '記録をコピー'; }, 2500);
});
$('sSave').addEventListener('click', async () => {
  S = readForm();
  saveSettings(S);
  try { localStorage.removeItem('mite-auto-model2'); } catch {}
  st.handle = null; st.greeted = false; st.lastError = ''; st.voiceFallback = false;
  $('settings').hidden = true;
  if (location.hash) history.replaceState(null, '', location.pathname);
  if (!st.ctx) st.ctx = new AudioContext();
  await st.ctx.resume(); // ボタンを押したので、音を出せる
  start();
});
$('sTest').addEventListener('click', async () => {
  const f = readForm();
  if (!f.hook) { $('sInfo').textContent = '送り先URLが空です'; return; }
  if (!f.token) { $('sInfo').textContent = '合言葉が空です（Apps Script に書いたものと同じ合言葉を入れてください）'; return; }
  const c = document.createElement('canvas'); c.width = 320; c.height = 120;
  const g = c.getContext('2d'); g.fillStyle = '#ffd400'; g.fillRect(0, 0, 320, 120);
  g.fillStyle = '#000'; g.font = 'bold 40px sans-serif'; g.fillText('テスト送信', 40, 75);
  const btn = $('sTest');
  if (btn.disabled) return;
  // テストした内容は、そのまま保存する（「保存」を押し忘れても、ボタンから送れるように）
  S = f;
  saveSettings(S);
  renderFamily();
  const keep = S;
  btn.disabled = true;
  btn.textContent = '送っています…';
  $('sInfo').textContent = '送っています…（10秒ほどかかります）';
  buzz(80);
  if (!st.ctx) st.ctx = new AudioContext();
  try { await st.ctx.resume(); } catch {}
  tone([880]);
  const MSG = {
    ok: '届きました',
    ng: '合言葉が違います（Apps Script の TOKEN と同じにしてください）',
    'no address': 'メールアドレスが未設定です（Apps Script の EMAILS を確認）',
    error: '受け口でエラーが起きました（Apps Script の「実行数」を確認）',
    timeout: '返事がありません（URL を確認）',
  };
  const lines = [];
  let allOk = true;
  try {
    const fam = (f.family || []).filter((p) => p.name);
    for (const p of fam.length ? fam : [{ name: '' }]) {
      const res = await sendToHook({ to: p.name, image: c.toDataURL('image/jpeg').split(',')[1], answer: 'これはテストです。', question: '', test: true });
      if (res !== 'ok') allOk = false;
      lines.push(`${p.name || '（名前なし）'}：${res === null ? '送りました（届いたかはメールで確認）' : (MSG[res] || `返事「${res.slice(0, 60)}」`)}`);
    }
  } finally { S = keep; }
  $('sInfo').textContent = lines.join('\n') + (allOk ? '\nメールも確かめてください。' : '');
  if (allOk) { sound.ready(); buzz(150); } else { sound.error(); }
  btn.textContent = allOk ? '送りました ✓' : 'もう一度テスト';
  btn.disabled = false;
  setTimeout(() => { btn.textContent = '送り先をテスト'; }, 5000);
});

// 画面上の文字を3秒長押しで設定を開く
// （終わった画面でも、まん中の文字を3秒長押しで開く）
// Chrome が長押しを「文字選び」や「メニュー」と勘違いして横取りしないようにし、
// 指が少しずれても数え続ける。押している間は残り秒数を出す。
let longPressed = false;
for (const el of [$('status'), $('endCover')]) {
  let timer = null, shown = '', cls = '', subShown = '';
  el.style.touchAction = 'none';
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  const cancel = () => {
    if (!timer) return;
    clearInterval(timer); timer = null;
    if (el.id === 'status' && !longPressed) { $('status').textContent = shown; $('status').className = cls; }
    if (el.id === 'endCover' && !longPressed) $('endSub').innerHTML = subShown;
  };
  el.addEventListener('pointerdown', (e) => {
    longPressed = false;
    shown = $('status').textContent; cls = $('status').className; subShown = $('endSub').innerHTML;
    try { el.setPointerCapture(e.pointerId); } catch {}
    let left = 3;
    const tick = () => {
      if (left <= 0) {
        clearInterval(timer); timer = null;
        longPressed = true; buzz(300);
        if (el.id === 'endCover') $('endSub').innerHTML = subShown;
        if (el.id === 'endCover' && st.ended && st.endReason === 'day') { unlockToday(); return; }
        openSettings();
        return;
      }
      if (el.id === 'status') setStatus(`設定まで ${left}`);
      else if (st.endReason !== 'day') $('endSub').textContent = `設定まで ${left}`;
      left--;
    };
    tick();
    timer = setInterval(tick, 1000);
  });
  el.addEventListener('pointerup', cancel);
  el.addEventListener('pointercancel', cancel);
}


// ---------- 小さな道具 ----------
function bufToB64(buf) {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64ToBytes(b64) {
  const s = atob(b64);
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
    .then((reg) => reg.update()).catch(() => {});
}
start();
