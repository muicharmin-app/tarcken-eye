'use strict';
/*
  映像通話の共通部品（お父さんのアプリ と 家族の「見る用のページ」の両方で使う）

  しくみ
  - 映像と声は、スマホ同士で直接やりとりする（WebRTC という仕組み）
  - つなぐための情報（offer / answer）は、写真の受け口（Google Apps Script）を通して交換する
  - モバイル回線などで直接つながれないときは、中継サーバー（TURN）を通す。設定で入れたときだけ使う
*/

const Call = {
  // 受け口に、通話の仲立ちを頼む
  async sig(hook, token, op, extra = {}) {
    const r = await fetch(hook, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ token, action: 'sig', op, ...extra }),
    });
    const t = await r.text();
    if (t.trim() === 'ng') throw new Error('合言葉が違います');
    try { return JSON.parse(t); } catch { throw new Error('受け口の返事が読めません：' + t.slice(0, 80)); }
  },

  // 接続の道を探すためのサーバー一覧（STUN は無料の Google のもの。TURN は設定にあれば足す）
  iceServers(s) {
    const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
    const urls = (s.turnUrls || '').split(/[\s,]+/).filter(Boolean);
    if (urls.length) list.push({ urls, username: s.turnUser || '', credential: s.turnPass || '' });
    return list;
  },

  // 接続の道を探し終わるのを待つ（最大 timeoutMs）。受け口では1回のやりとりで全部渡すため
  waitIce(pc, timeoutMs = 4000) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { pc.removeEventListener('icegatheringstatechange', check); resolve(); };
      const check = () => { if (pc.iceGatheringState === 'complete') done(); };
      pc.addEventListener('icegatheringstatechange', check);
      setTimeout(done, timeoutMs);
    });
  },

  // 写真などの大きなデータを、小分けにして送る
  sendBig(ch, kind, b64) {
    const CHUNK = 15000;
    ch.send(JSON.stringify({ t: kind + '-start', n: Math.ceil(b64.length / CHUNK) }));
    for (let i = 0; i < b64.length; i += CHUNK) ch.send(JSON.stringify({ t: kind + '-part', d: b64.slice(i, i + CHUNK) }));
    ch.send(JSON.stringify({ t: kind + '-end' }));
  },
};
