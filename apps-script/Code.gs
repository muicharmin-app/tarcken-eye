/**
 * 「みてちょう」写真の受け口（Google Apps Script）
 *
 * お父さんのスマホから届いた写真とAIの答えを、押された家族にメールで知らせます。
 * 写真はメールに添付するだけで、Googleドライブには保存しません。
 *
 * もう一つの役目：遠隔で「今日の制限」を解除する。
 *   家族がこのURLの末尾に ?action=unlock&token=合言葉 を付けて開くと「解除しました」と出て、
 *   お父さんのスマホが30秒ほどで気づいて、また使えるようになります。
 *   &scope=month も付けると、今月の分も解除します。
 *
 * 三つ目の役目：映像通話の「仲立ち」。
 *   家族の「見る用のページ」とお父さんのアプリが、ここを通して接続情報を交換します。
 *   映像や声そのものはここを通りません（スマホ同士で直接やりとりします）。
 *
 * ★ 下の「設定」の部分だけ書きかえてください。
 *   ここに書くメールアドレスや合言葉は、あなたの Google アカウントの中だけにあり、
 *   GitHub（公開されるリポジトリ）には入りません。
 *   リポジトリにあるこのファイルは「ひな形」なので、本物のアドレスを書いてコミットしないでください。
 */

// ===== 設定 =====
const TOKEN = 'ここに合言葉';          // アプリの設定画面の「合言葉」と同じにする（長めの適当な文字列）
const EMAILS = {
  // 'アプリに入れた名前': 'メールアドレス',
  'ひろあき': 'hiroaki@example.com',
  // 'あんな': '',
  // 'えりか': '',
  // 'りさ': '',
};
const ALWAYS_CC = '';                   // 毎回コピーを受け取る人（いなければ空のまま）
// ================

function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    if (!TOKEN || data.token !== TOKEN) return text_('ng');
    if (data.action === 'sig') return sig_(data);

    const to = EMAILS[data.to] || Object.values(EMAILS).find(Boolean);
    if (!to) return text_('no address');

    const when = Utilities.formatDate(new Date(data.time || Date.now()), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
    const blob = data.image
      ? Utilities.newBlob(Utilities.base64Decode(data.image), 'image/jpeg', `みてちょう_${when.replace(/[: ]/g, '-')}.jpg`)
      : null;

    const subject = (data.test ? '【テスト】' : '') + `お父さんから「${data.to || ''}に聞く」が届きました（${when}）`;
    const body = [
      `お父さんが「${data.to || ''}に聞く」を押しました。このあと電話がかかってきます。`,
      '',
      '■ お父さんの質問（聞き取った文字）',
      data.question || '（なし）',
      '',
      '■ AIの答え（最近のもの）',
      data.answer || '（なし）',
      '',
      '■ 写真',
      blob ? 'このメールに添付しています。' : '（写真なし：カメラが止まっていました）',
      '',
      '■ 映像で見る',
      data.viewLink
        ? '電話で話して映像が見たくなったら、このリンクを開いてから電話を切ってください。お父さんのアプリが自動でつながります。\n' + data.viewLink
        : '（未設定）',
    ].join('\n');

    const opts = { name: 'みてちょう' };
    if (blob) opts.attachments = [blob];
    if (ALWAYS_CC && ALWAYS_CC !== to) opts.cc = ALWAYS_CC;
    MailApp.sendEmail(to, subject, body, opts);
    return text_('ok');
  } catch (err) {
    console.error(err);
    return text_('error');
  }
}

// 遠隔解除：家族が開く（action=unlock）／お父さんのスマホが確かめに来る（action=status）
function doGet(e) {
  const p = (e && e.parameter) || {};
  if (!TOKEN || p.token !== TOKEN) return text_('ng');
  const props = PropertiesService.getScriptProperties();
  if (p.action === 'unlock') {
    const now = new Date();
    const month = p.scope === 'month';
    if (month) {
      props.setProperties({ unlockMonth: Utilities.formatDate(now, 'Asia/Tokyo', 'yyyy-MM'), unlockMonthAt: String(Date.now()) });
    } else {
      props.setProperties({ unlockDay: Utilities.formatDate(now, 'Asia/Tokyo', 'yyyy-MM-dd'), unlockAt: String(Date.now()) });
    }
    const what = month ? '今月の制限' : '今日の制限';
    const when = Utilities.formatDate(now, 'Asia/Tokyo', 'HH:mm');
    return HtmlService.createHtmlOutput(
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<div style="font-family:sans-serif;padding:24px">' +
      '<h1 style="font-size:40px;margin:0 0 16px">解除しました</h1>' +
      '<p style="font-size:22px;line-height:1.6">' + when + ' に、' + what + 'を解除しました。<br>' +
      '30秒ほどで、お父さんのスマホがまた使えるようになります。</p></div>'
    ).setTitle('みてちょう 解除');
  }
  // action=status：最後に解除した日と時刻を返す
  const out = {
    unlockDay: props.getProperty('unlockDay') || '', unlockAt: Number(props.getProperty('unlockAt') || 0),
    unlockMonth: props.getProperty('unlockMonth') || '', unlockMonthAt: Number(props.getProperty('unlockMonthAt') || 0),
  };
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

// ---------- 映像通話の仲立ち ----------
// 家族のページ（見る側）とお父さんのアプリ（写す側）が、接続情報（offer / answer）を交換する。
// 情報は数分で自動的に消える一時置き場（CacheService）に置く。
function sig_(d) {
  const c = CacheService.getScriptCache();
  const now = Date.now();
  const out = {};
  switch (d.op) {
    case 'wait': // 見る側：「待っています」を知らせ、お父さんからの offer があれば受け取る
      if (d.fresh) c.removeAll(['offer', 'answer']);
      c.putAll({ waitAt: String(now), waitName: String(d.name || '') }, 60);
      out.offer = c.get('offer');
      break;
    case 'stopWait':
      c.removeAll(['waitAt', 'waitName']);
      break;
    case 'poll': // 写す側：家族が待っているか
      out.waitAge = c.get('waitAt') ? now - Number(c.get('waitAt')) : -1;
      out.name = c.get('waitName') || '';
      break;
    case 'offer':
      c.remove('answer');
      c.put('offer', String(d.sdp || ''), 300);
      break;
    case 'answer':
      c.put('answer', String(d.sdp || ''), 300);
      break;
    case 'getAnswer':
      out.answer = c.get('answer');
      break;
    case 'hangup':
      c.removeAll(['offer', 'answer', 'waitAt', 'waitName']);
      break;
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function text_(s) {
  return ContentService.createTextOutput(s).setMimeType(ContentService.MimeType.TEXT);
}

// 設定のあと、エディタでこの関数を一度「実行」すると、許可の画面が出ます（最初の1回だけ）。
function setupTest() {
  MailApp.sendEmail(Session.getActiveUser().getEmail(), 'みてちょう：設定テスト', 'Apps Script の許可が完了しました。');
}
