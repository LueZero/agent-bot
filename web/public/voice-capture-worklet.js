class VoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.active = false;
    this.phase = 0;
    this.sum = 0;
    this.referenceSum = 0;
    this.count = 0;
    this.samples = [];
    this.referenceSamples = [];
    this.port.onmessage = ({ data }) => {
      if (data === 'start') {
        this.phase = 0;
        this.sum = 0;
        this.referenceSum = 0;
        this.count = 0;
        this.samples = [];
        this.referenceSamples = [];
        this.active = true;
      } else if (data === 'stop') {
        this.active = false;
        if (this.samples.length) this.flush();
        this.port.postMessage({ type: 'stopped' });
      }
    };
  }

  flush() {
    const bytes = new ArrayBuffer(this.samples.length * 2);
    const view = new DataView(bytes);
    const reference = new ArrayBuffer(this.referenceSamples.length * 2);
    const referenceView = new DataView(reference);
    for (let i = 0; i < this.samples.length; i++) view.setInt16(i * 2, this.samples[i], true);
    for (let i = 0; i < this.referenceSamples.length; i++) referenceView.setInt16(i * 2, this.referenceSamples[i], true);
    this.samples = [];
    this.referenceSamples = [];
    this.port.postMessage({ type: 'audio', bytes, reference }, [bytes, reference]);
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    const reference = inputs[1]?.[0];
    if (!this.active || !input) return true;
    for (let i = 0; i < input.length; i++) {
      const sample = input[i];
      this.sum += sample;
      this.referenceSum += reference?.[i] ?? 0;
      this.count++;
      this.phase += 16000;
      if (this.phase >= sampleRate) {
        const average = Math.max(-1, Math.min(1, this.sum / this.count));
        const referenceAverage = Math.max(-1, Math.min(1, this.referenceSum / this.count));
        this.samples.push(Math.round(average < 0 ? average * 32768 : average * 32767));
        this.referenceSamples.push(Math.round(referenceAverage < 0 ? referenceAverage * 32768 : referenceAverage * 32767));
        this.phase -= sampleRate;
        this.sum = 0;
        this.referenceSum = 0;
        this.count = 0;
        if (this.samples.length === 320) this.flush();
      }
    }
    return true;
  }
}

registerProcessor('voice-capture', VoiceCaptureProcessor);
