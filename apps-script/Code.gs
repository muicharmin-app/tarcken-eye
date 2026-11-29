/**
 * 「みてちょう」写真の受け口（Google Apps Script）
 *
 * お父さんのスマホから届いた写真とAIの答えを
 *   1) Googleドライブのフォルダに保存し
 *   2) 押された家族にメールで知らせます。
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
const FOLDER_NAME = 'みてちょう 写真';    // 写真を保存するドライブのフォルダ名
// ================

function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    if (!TOKEN || data.token !== TOKEN) return text_('ng');

    const to = EMAILS[data.to] || Object.values(EMAILS).find(Boolean);
    if (!to) return text_('no address');

    const when = Utilities.formatDate(new Date(data.time || Date.now()), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
    const blob = data.image
      ? Utilities.newBlob(Utilities.base64Decode(data.image), 'image/jpeg', `みてちょう_${when.replace(/[: ]/g, '-')}.jpg`)
      : null;
    const file = blob ? folder_().createFile(blob) : null;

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
      '■ 写真（ドライブに保存）',
      file ? file.getUrl() : '（写真なし：カメラが止まっていました）',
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

function folder_() {
  const it = DriveApp.getFoldersByName(FOLDER_NAME);
  return it.hasNext() ? it.next() : DriveApp.createFolder(FOLDER_NAME);
}

function text_(s) {
  return ContentService.createTextOutput(s).setMimeType(ContentService.MimeType.TEXT);
}

// 設定のあと、エディタでこの関数を一度「実行」すると、許可の画面が出ます（最初の1回だけ）。
function setupTest() {
  folder_();
  MailApp.sendEmail(Session.getActiveUser().getEmail(), 'みてちょう：設定テスト', 'Apps Script の許可が完了しました。');
}
