export type VoiceTurnState = 'listening' | 'speaking' | 'waiting' | 'buffering';
export type VoiceCommand = { type: 'start' | 'end' | 'interrupt' } | { type: 'audio'; audio: ArrayBuffer };
export type VoiceTurnMode = 'legacy' | 'client-live' | 'server-vad';

interface VoiceTurnCallbacks {
  send(command: VoiceCommand): void;
  speechStarted(): void;
  turnStarted(): void;
  stateChanged(state: VoiceTurnState): void;
}

interface Turn {
  frames: ArrayBuffer[];
  frameCount: number;
  silentFrames: number;
  recentSpeech: boolean[];
  recentSpeechFrames: number;
  complete: boolean;
  sent: boolean;
}

const PRE_ROLL_FRAMES = 15;
const SPEECH_START_FRAMES = 3;
const SPEECH_INTERRUPT_FRAMES = 8;
const SILENCE_END_FRAMES = 50;
const SILENCE_END_MAX_SPEECH_FRAMES = 10;
const SILENCE_END_MIN_CONSECUTIVE_FRAMES = 8;
const MAX_TURN_FRAMES = 2750;
const MAX_BUFFERED_FRAMES = 2750;

export class VoiceTurns {
  private readonly callbacks: VoiceTurnCallbacks;
  private ready = false;
  private waiting = false;
  private interrupted = false;
  private current: Turn | undefined;
  private readonly queued: Turn[] = [];
  private preRoll: ArrayBuffer[] = [];
  private speechFrames = 0;
  private bufferedFrames = 0;
  private mode: VoiceTurnMode = 'legacy';
  private serverSpeaking = false;
  private serverSilence = 0;

  constructor(callbacks: VoiceTurnCallbacks) {
    this.callbacks = callbacks;
  }

  setMode(mode: VoiceTurnMode): void {
    this.mode = mode;
  }

  providerReady(): void {
    this.ready = true;
    this.waiting = false;
    this.interrupted = false;
    this.pump();
  }

  responseStarted(): void {
    this.waiting = true;
    this.interrupted = false;
  }

  responseFinished(): void {
    this.waiting = false;
    this.interrupted = false;
  }

  accept(frame: ArrayBuffer, speech: boolean, playbackActive = false): void {
    if (frame.byteLength !== 640) throw new Error('麥克風音訊格式不正確');
    if (this.mode === 'server-vad') {
      if (!this.ready) return;
      this.callbacks.send({ type: 'audio', audio: frame });
      if (this.serverSpeaking) {
        this.serverSilence = speech ? 0 : this.serverSilence + 1;
        if (this.serverSilence >= 30) this.serverSpeaking = false;
        return;
      }
      this.speechFrames = speech ? this.speechFrames + 1 : 0;
      const requiredFrames = this.waiting || playbackActive ? SPEECH_INTERRUPT_FRAMES : SPEECH_START_FRAMES;
      if (this.speechFrames < requiredFrames) return;
      this.serverSpeaking = true;
      this.serverSilence = 0;
      this.speechFrames = 0;
      this.callbacks.speechStarted();
      this.interrupt(playbackActive);
      return;
    }
    if (!this.current) {
      this.preRoll.push(frame);
      if (this.preRoll.length > PRE_ROLL_FRAMES) this.preRoll.shift();
      this.speechFrames = speech ? this.speechFrames + 1 : 0;
      const requiredFrames = this.waiting || playbackActive ? SPEECH_INTERRUPT_FRAMES : SPEECH_START_FRAMES;
      if (this.speechFrames < requiredFrames) return;
      if (this.bufferedFrames + this.preRoll.length > MAX_BUFFERED_FRAMES) {
        throw new Error('語音暫存已滿，請稍後再試');
      }
      this.callbacks.speechStarted();
      this.interrupt(this.mode === 'client-live' && playbackActive);
      let turn = this.queued.at(-1);
      if (turn && turn.complete && !turn.sent) {
        if (turn.frameCount + this.preRoll.length > MAX_TURN_FRAMES) throw new Error('單次發話時間過長，請停頓後再試');
        turn.frames.push(...this.preRoll);
        turn.frameCount += this.preRoll.length;
        turn.silentFrames = 0;
        turn.recentSpeech = [];
        turn.recentSpeechFrames = 0;
        turn.complete = false;
      } else {
        turn = {
          frames: this.preRoll, frameCount: this.preRoll.length, silentFrames: 0,
          recentSpeech: [], recentSpeechFrames: 0, complete: false, sent: false,
        };
        this.queued.push(turn);
      }
      this.bufferedFrames += this.preRoll.length;
      this.current = turn;
      this.preRoll = [];
      this.speechFrames = 0;
      this.pump();
      if (!turn.sent) this.callbacks.stateChanged('buffering');
      return;
    }

    const turn = this.current;
    turn.frameCount++;
    if (turn.frameCount > MAX_TURN_FRAMES) throw new Error('單次發話時間過長，請停頓後再試');
    if (turn.sent) this.callbacks.send({ type: 'audio', audio: frame });
    else {
      if (this.bufferedFrames >= MAX_BUFFERED_FRAMES) throw new Error('語音暫存已滿，請稍後再試');
      turn.frames.push(frame);
      this.bufferedFrames++;
    }
    turn.silentFrames = speech ? 0 : turn.silentFrames + 1;
    turn.recentSpeech.push(speech);
    if (speech) turn.recentSpeechFrames++;
    if (turn.recentSpeech.length > SILENCE_END_FRAMES && turn.recentSpeech.shift()) turn.recentSpeechFrames--;
    if (this.mode === 'client-live') {
      if (turn.silentFrames < 30) return;
    } else if (turn.recentSpeech.length < SILENCE_END_FRAMES
      || turn.silentFrames < SILENCE_END_MIN_CONSECUTIVE_FRAMES
      || turn.recentSpeechFrames > SILENCE_END_MAX_SPEECH_FRAMES) return;
    turn.complete = true;
    this.current = undefined;
    if (turn.sent) this.finishTurn();
    else this.callbacks.stateChanged('buffering');
  }

  private interrupt(playbackActive = false): void {
    if ((!this.waiting && !playbackActive) || this.interrupted) return;
    this.interrupted = true;
    this.callbacks.send({ type: 'interrupt' });
  }

  private finishTurn(): void {
    this.callbacks.send({ type: 'end' });
    this.waiting = true;
    this.ready = this.mode === 'client-live';
    this.interrupted = false;
    this.callbacks.stateChanged('waiting');
    if (this.queued.length) {
      this.callbacks.speechStarted();
      this.interrupt();
    }
  }

  private pump(): void {
    if (!this.ready) return;
    const turn = this.queued.shift();
    if (!turn) {
      this.callbacks.stateChanged('listening');
      return;
    }
    this.ready = false;
    turn.sent = true;
    this.callbacks.turnStarted();
    this.callbacks.send({ type: 'start' });
    for (const frame of turn.frames) this.callbacks.send({ type: 'audio', audio: frame });
    this.bufferedFrames -= turn.frames.length;
    turn.frames = [];
    if (turn.complete) this.finishTurn();
    else this.callbacks.stateChanged('speaking');
  }
}
