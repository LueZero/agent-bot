const FRAME_SAMPLES = 320;
const SAMPLE_RATE = 16000;
const HISTORY_SAMPLES = SAMPLE_RATE;
const MAX_DELAY_SAMPLES = SAMPLE_RATE * 0.8;
const SEARCH_STEP = 2;
const SAMPLE_GROUP = 4;
const CORRELATION_THRESHOLD = 0.55;
const MIN_REFERENCE_LEVEL = 120;
const MIN_VOICE_LEVEL = 100;
const MIN_VOICE_LEVEL_DURING_PLAYBACK = 350;

export function hasVoiceLevel(samples: Int16Array, playbackActive = false): boolean {
  let energy = 0;
  for (const sample of samples) energy += sample * sample;
  const threshold = playbackActive ? MIN_VOICE_LEVEL_DURING_PLAYBACK : MIN_VOICE_LEVEL;
  return energy >= samples.length * threshold * threshold;
}

export function isEchoDominant(microphone: Int16Array, cleaned: Int16Array): boolean {
  if (microphone === cleaned) return false;
  let inputEnergy = 0, residualEnergy = 0;
  for (let i = 0; i < microphone.length; i++) {
    inputEnergy += microphone[i] * microphone[i];
    residualEnergy += cleaned[i] * cleaned[i];
  }
  return inputEnergy > 0 && residualEnergy < inputEnergy * 0.25;
}

export class VoiceEcho {
  private readonly history = new Float64Array(HISTORY_SAMPLES * 2);
  private cursor = 0;
  private available = 0;
  private referenceTailFrames = 0;

  suppress(microphone: Int16Array, reference: Int16Array): Int16Array {
    if (microphone.length !== FRAME_SAMPLES || reference.length !== FRAME_SAMPLES) {
      throw new Error('麥克風音訊格式不正確');
    }
    let referenceEnergy = 0;
    for (const sample of reference) {
      referenceEnergy += sample * sample;
      this.history[this.cursor] = sample;
      this.history[this.cursor + HISTORY_SAMPLES] = sample;
      this.cursor = (this.cursor + 1) % HISTORY_SAMPLES;
    }
    this.available = Math.min(HISTORY_SAMPLES, this.available + FRAME_SAMPLES);
    this.referenceTailFrames = referenceEnergy >= FRAME_SAMPLES * 25 * 25
      ? MAX_DELAY_SAMPLES / FRAME_SAMPLES + 1
      : Math.max(0, this.referenceTailFrames - 1);
    if (!this.referenceTailFrames) return microphone;

    let micEnergy = 0;
    const grouped = new Float64Array(FRAME_SAMPLES / SAMPLE_GROUP);
    for (let i = 0; i < FRAME_SAMPLES; i += SAMPLE_GROUP) {
      const sample = microphone[i] + microphone[i + 1] + microphone[i + 2] + microphone[i + 3];
      grouped[i / SAMPLE_GROUP] = sample;
      micEnergy += sample * sample;
    }
    if (micEnergy < MIN_REFERENCE_LEVEL * MIN_REFERENCE_LEVEL * grouped.length) return microphone;

    const maxDelay = Math.min(MAX_DELAY_SAMPLES, this.available - FRAME_SAMPLES);
    let bestDelay = -1;
    let bestScore = CORRELATION_THRESHOLD;
    for (let delay = 0; delay <= maxDelay; delay += SEARCH_STEP) {
      const start = (this.cursor - FRAME_SAMPLES - delay + HISTORY_SAMPLES) % HISTORY_SAMPLES;
      let dot = 0, refEnergy = 0;
      for (let i = 0; i < FRAME_SAMPLES; i += SAMPLE_GROUP) {
        const value = this.history[start + i] + this.history[start + i + 1]
          + this.history[start + i + 2] + this.history[start + i + 3];
        dot += grouped[i / SAMPLE_GROUP] * value;
        refEnergy += value * value;
      }
      if (refEnergy < MIN_REFERENCE_LEVEL * MIN_REFERENCE_LEVEL * grouped.length) continue;
      const score = Math.abs(dot) / Math.sqrt(micEnergy * refEnergy);
      if (score > bestScore) {
        bestScore = score;
        bestDelay = delay;
      }
    }
    if (bestDelay < 0) return microphone;

    let bestStart = 0, bestDot = 0, bestEnergy = 0, bestFullScore = 0;
    for (let delay = Math.max(0, bestDelay - SEARCH_STEP + 1); delay <= Math.min(maxDelay, bestDelay + SEARCH_STEP - 1); delay++) {
      const start = (this.cursor - FRAME_SAMPLES - delay + HISTORY_SAMPLES) % HISTORY_SAMPLES;
      let dot = 0, refEnergy = 0, inputEnergy = 0;
      for (let i = 0; i < FRAME_SAMPLES; i++) {
        const input = microphone[i], value = this.history[start + i];
        dot += input * value;
        inputEnergy += input * input;
        refEnergy += value * value;
      }
      if (!inputEnergy || !refEnergy) continue;
      const score = Math.abs(dot) / Math.sqrt(inputEnergy * refEnergy);
      if (score > bestFullScore) {
        bestFullScore = score;
        bestStart = start;
        bestDot = dot;
        bestEnergy = refEnergy;
      }
    }
    if (bestFullScore < CORRELATION_THRESHOLD || !bestEnergy) return microphone;
    const gain = Math.max(-4, Math.min(4, bestDot / bestEnergy));
    const output = new Int16Array(FRAME_SAMPLES);
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      output[i] = Math.max(-32768, Math.min(32767, Math.round(microphone[i] - gain * this.history[bestStart + i])));
    }
    return output;
  }
}
