// マイクの音を 16kHz・16bit の形に変えて、アプリ本体に渡す小さな部品。
class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0;
    this.buf = new Int16Array(1600); // 0.1秒分
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    let sum = 0;
    for (let i = 0; i < ch.length; i++) sum += ch[i] * ch[i];
    const level = Math.sqrt(sum / ch.length);
    // 簡易な間引き（ダウンサンプリング）
    while (this.pos < ch.length) {
      const s = Math.max(-1, Math.min(1, ch[Math.floor(this.pos)]));
      this.buf[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.n === this.buf.length) {
        this.port.postMessage({ pcm: this.buf.buffer, level }, [this.buf.buffer]);
        this.buf = new Int16Array(1600);
        this.n = 0;
      }
      this.pos += this.ratio;
    }
    this.pos -= ch.length;
    this.level = Math.max(this.level || 0, level);
    this.blocks = (this.blocks || 0) + 1;
    if (this.blocks % 10 === 0) {
      // 音の大きさは約0.025秒ごとにまとめて知らせる
      this.port.postMessage({ level: this.level });
      this.level = 0;
    }
    return true;
  }
}
registerProcessor('mic-processor', MicProcessor);
