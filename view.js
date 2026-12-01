'use strict';
/*
  みてちょう「見る用のページ」（家族のスマホで開く）
  - 「お父さんを待つ」を押すと、受け口に「待っています」を知らせ続ける
  - お父さんのアプリが開いていれば、お父さん側から自動でつないでくる
  - つながると、お父さんの後ろのカメラの映像が見え、声で話せる（こちらの顔は送らない）
  - 「写真」：お父さんのカメラで高画質の写真を撮って、ここに表示する
  - 「ライト」：お父さんのスマホのライトをつける・消す（機種によっては使えない）
*/
const $ = (id) => document.getElementById(id);
const WAIT_MS = 10 * 60 * 1000; // 待つのは最大10分

// 設定：リンクの # 以降（h=受け口URL, t=合言葉, n=名前, tu/tn/tp=中継サーバー）から読み、このスマホに保存する
const VKEY = 'mite-view';
let V = {};
try { V = JSON.parse(localStorage.getItem(VKEY)) || {}; } catch {}
(() => {
  const p = new URLSearchParams(location.hash.slice(1));
  const map = { h: 'hook', t: 'token', n: 'name', tu: 'turnUrls', tn: 'turnUser', tp: 'turnPass' };
  let changed = false;
  for (const [k, key] of Object.entries(map)) if (p.has(k)) { V[key] = p.get(k); changed = true; }
  // このスマホに「みてちょう」本体の設定があれば、足りない所はそこから使う
  try {
    const S = JSON.parse(localStorage.getItem('mite-settings')) || {};
    for (const key of ['hook', 'token', 'turnUrls', 'turnUser', 'turnPass']) if (!V[key] && S[key]) V[key] = S[key];
  } catch {}
  if (changed) {
    try { localStorage.setItem(VKEY, JSON.stringify(V)); } catch {}
    history.replaceState(null, '', location.pathname); // 合言葉をアドレス欄に残さない
  }
})();

const st = { pc: null, dc: null, waiting: false, waitTimer: null, handledOffer: '', mic: null, torch: false, photo: null };
const setStatus = (t) => { $('status').textContent = t; };
const buzz = (p) => { try { navigator.vibrate && navigator.vibrate(p); } catch {} };

function showStart(label = 'お父さんを<br>待つ') {
  $('startBtn').innerHTML = label;
  $('startBtn').hidden = false;
}

function init() {
  if (!V.hook || !V.token) {
    setStatus('設定がありません');
    $('setup').hidden = false;
    $('stage').hidden = true; $('bar').hidden = true;
    $('vName').value = V.name || '';
    return;
  }
  if (!V.name) {
    $('setup').hidden = false;
    $('stage').hidden = true; $('bar').hidden = true;
    setStatus('最初に名前を入れてください');
    return;
  }
  setStatus(`${V.name}さん用`);
  showStart();
}
$('vSave').addEventListener('click', () => {
  V.name = $('vName').value.trim();
  try { localStorage.setItem(VKEY, JSON.stringify(V)); } catch {}
  $('setup').hidden = true; $('stage').hidden = false; $('bar').hidden = false;
  init();
});

// ---------- 待つ ----------
$('startBtn').addEventListener('click', async () => {
  $('startBtn').hidden = true;
  // 自分の声を送るためのマイク（ボタンを押したここで許可をもらう）
  try {
    st.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch {
    st.mic = null;
    alert('マイクが使えないので、声は送れません（映像を見ることはできます）');
  }
  startWaiting();
});

async function startWaiting() {
  st.waiting = true;
  st.handledOffer = '';
  const t0 = Date.now();
  let fresh = true;
  setStatus('お父さんを待っています');
  const tick = async () => {
    if (!st.waiting) return;
    if (Date.now() - t0 > WAIT_MS) {
      stopWaiting();
      setStatus('10分待ったので、いったんやめました');
      showStart('もう一度<br>待つ');
      return;
    }
    try {
      const r = await Call.sig(V.hook, V.token, 'wait', { fresh, name: V.name });
      fresh = false;
      if (r.offer && r.offer !== st.handledOffer) {
        st.handledOffer = r.offer;
        await answer(r.offer);
      }
    } catch (e) {
      setStatus('受け口につながりません：' + (e.message || e));
    }
    if (st.waiting) st.waitTimer = setTimeout(tick, 2500);
  };
  tick();
}
function stopWaiting() {
  st.waiting = false;
  clearTimeout(st.waitTimer);
  Call.sig(V.hook, V.token, 'stopWait').catch(() => {});
}

// ---------- つなぐ（お父さんからの offer に answer を返す） ----------
async function answer(offerText) {
  setStatus('つないでいます…');
  closePc();
  const pc = new RTCPeerConnection({ iceServers: Call.iceServers(V) });
  st.pc = pc;
  if (st.mic) st.mic.getAudioTracks().forEach((t) => pc.addTrack(t, st.mic));
  pc.ontrack = (ev) => {
    const v = $('remote');
    if (v.srcObject !== ev.streams[0]) v.srcObject = ev.streams[0];
    v.play().catch(() => {});
  };
  pc.ondatachannel = (ev) => setupChannel(ev.channel);
  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    if (s === 'connected') {
      stopWaiting();
      setStatus('お父さんと つながっています');
      buzz(150);
      ['photoBtn', 'torchBtn', 'hangBtn'].forEach((id) => { $(id).disabled = false; });
    } else if (s === 'failed' || s === 'closed') {
      ended(s === 'failed' ? 'つながりませんでした（中継サーバーの設定が必要かもしれません）' : '切れました');
    } else if (s === 'disconnected') {
      setStatus('電波が弱いようです…');
      setTimeout(() => { if (pc.connectionState === 'disconnected') ended('切れました'); }, 8000);
    }
  };
  await pc.setRemoteDescription(JSON.parse(offerText));
  await pc.setLocalDescription(await pc.createAnswer());
  await Call.waitIce(pc);
  await Call.sig(V.hook, V.token, 'answer', { sdp: JSON.stringify(pc.localDescription) });
}

function setupChannel(ch) {
  st.dc = ch;
  ch.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.t === 'photo-start') { st.photo = []; setStatus(`写真を受け取っています…`); }
    else if (m.t === 'photo-part' && st.photo) st.photo.push(m.d);
    else if (m.t === 'photo-end' && st.photo) { showPhoto(st.photo.join('')); st.photo = null; setStatus('お父さんと つながっています'); }
    else if (m.t === 'photo-fail') setStatus('写真を撮れませんでした');
    else if (m.t === 'torch') {
      st.torch = !!m.on;
      $('torchBtn').textContent = m.supported === false ? 'ライト×' : (st.torch ? 'ライト消す' : 'ライト');
      if (m.supported === false) setStatus('お父さんのスマホはライトを操作できません');
    } else if (m.t === 'bye' && st.pc) ended('お父さんが切りました');
  };
}

function closePc() {
  if (st.pc) { try { st.pc.close(); } catch {} }
  st.pc = null; st.dc = null;
}
function ended(msg) {
  closePc();
  $('remote').srcObject = null;
  ['photoBtn', 'torchBtn', 'hangBtn'].forEach((id) => { $(id).disabled = true; });
  $('torchBtn').textContent = 'ライト';
  setStatus(msg);
  buzz([100, 80, 100]);
  Call.sig(V.hook, V.token, 'hangup').catch(() => {});
  showStart('もう一度<br>待つ');
}

// ---------- ボタン ----------
const sendCmd = (obj) => { if (st.dc && st.dc.readyState === 'open') st.dc.send(JSON.stringify(obj)); };
$('photoBtn').addEventListener('click', () => { setStatus('写真を撮っています…'); sendCmd({ t: 'photo' }); });
$('torchBtn').addEventListener('click', () => sendCmd({ t: 'torch', on: !st.torch }));
$('hangBtn').addEventListener('click', () => {
  sendCmd({ t: 'bye' });
  stopWaiting();
  const dc = st.dc;
  st.pc && (st.pc.onconnectionstatechange = null);
  if (dc) dc.onmessage = null; // こちらから切ったので、お父さん側の「切った」は表示しない
  ended('切りました');
});

function showPhoto(b64) {
  const url = 'data:image/jpeg;base64,' + b64;
  $('photoImg').src = url;
  $('photoImg').classList.remove('zoom');
  $('zoomBtn').textContent = '拡大';
  $('saveLink').href = url;
  $('photoView').hidden = false;
  buzz(80);
}
$('zoomBtn').addEventListener('click', () => {
  const z = $('photoImg').classList.toggle('zoom');
  $('zoomBtn').textContent = z ? '元の大きさ' : '拡大';
});
$('photoImg').addEventListener('click', () => $('zoomBtn').click());
$('closePhoto').addEventListener('click', () => { $('photoView').hidden = true; });

window.addEventListener('pagehide', () => { if (st.waiting) stopWaiting(); });
init();
