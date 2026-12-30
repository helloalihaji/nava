// Native Web Speech Synthesis wrapper hardened for iOS Safari / Mobile WebKit:
// - Retains a strong reference to the active SpeechSynthesisUtterance so WebKit never GCs it
// - Watchdog + stalled-queue detector guarantees onEnd ALWAYS fires (never mutes mic forever)
// - Monotonic speakSeq prevents a previous utterance's delayed onerror from clobbering a new one
// - cancel() always invokes pending onEnd cleanly so ttsMutedMic can never stay stuck true

import { getLang } from "../registry/languages";

class TtsManager {
  private voices: SpeechSynthesisVoice[] = [];
  private listeners = new Set<() => void>();
  private speaking = false;
  private speakSeq = 0;
  private activeUtter: SpeechSynthesisUtterance | null = null;
  private pendingOnEnd: (() => void) | null = null;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private startProbeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      this.refreshVoices();
      window.speechSynthesis.addEventListener?.("voiceschanged", () => {
        this.refreshVoices();
      });
    }
  }

  private refreshVoices() {
    if (!("speechSynthesis" in window)) return;
    this.voices = window.speechSynthesis.getVoices() || [];
    for (const fn of this.listeners) fn();
  }

  onVoicesChanged(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  getVoiceFor(langCode: string): SpeechSynthesisVoice | null {
    if (!("speechSynthesis" in window)) return null;
    if (this.voices.length === 0) {
      this.voices = window.speechSynthesis.getVoices() || [];
    }
    const base = langCode.toLowerCase().split("-")[0];
    const bcp47 = getLang(langCode).bcp47.toLowerCase();

    const matches = this.voices.filter((v) => {
      const vl = (v.lang || "").toLowerCase().replace("_", "-");
      return vl === bcp47 || vl === base || vl.startsWith(`${base}-`);
    });
    if (matches.length === 0) return null;

    const localExact = matches.find(
      (v) => v.localService && v.lang.toLowerCase().replace("_", "-") === bcp47
    );
    if (localExact) return localExact;
    const localAny = matches.find((v) => v.localService);
    if (localAny) return localAny;
    return matches[0];
  }

  hasVoiceFor(langCode: string): boolean {
    return this.getVoiceFor(langCode) !== null;
  }

  isSpeaking(): boolean {
    return this.speaking;
  }

  private clearTimers() {
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.startProbeTimer !== null) {
      clearTimeout(this.startProbeTimer);
      this.startProbeTimer = null;
    }
  }

  private finishActive(seq: number) {
    if (seq !== this.speakSeq) return;
    this.clearTimers();
    this.speaking = false;
    if (this.activeUtter) {
      this.activeUtter.onstart = null;
      this.activeUtter.onend = null;
      this.activeUtter.onerror = null;
      this.activeUtter = null;
    }
    const cb = this.pendingOnEnd;
    this.pendingOnEnd = null;
    cb?.();
  }

  cancel() {
    this.speakSeq++;
    this.clearTimers();
    this.speaking = false;
    if (this.activeUtter) {
      this.activeUtter.onstart = null;
      this.activeUtter.onend = null;
      this.activeUtter.onerror = null;
      this.activeUtter = null;
    }
    const cb = this.pendingOnEnd;
    this.pendingOnEnd = null;
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }
    }
    cb?.();
  }

  speak(
    text: string,
    langCode: string,
    callbacks?: { onStart?: () => void; onEnd?: () => void }
  ): boolean {
    const clean = text.trim();
    if (!clean || typeof window === "undefined" || !("speechSynthesis" in window)) {
      return false;
    }
    const voice = this.getVoiceFor(langCode);
    if (!voice) return false;

    const hadActive = this.speaking || window.speechSynthesis.speaking || window.speechSynthesis.pending;
    this.cancel();

    const seq = ++this.speakSeq;
    const utter = new SpeechSynthesisUtterance(clean);
    utter.voice = voice;
    utter.lang = voice.lang || getLang(langCode).bcp47;
    utter.rate = 1.02;

    this.activeUtter = utter;
    this.pendingOnEnd = callbacks?.onEnd ?? null;
    this.speaking = true;

    let started = false;
    utter.onstart = () => {
      if (seq !== this.speakSeq) return;
      started = true;
    };
    utter.onend = () => this.finishActive(seq);
    utter.onerror = () => this.finishActive(seq);

    // Notify caller ONCE synchronously
    callbacks?.onStart?.();

    const dispatchSpeak = () => {
      if (seq !== this.speakSeq) return;
      try {
        window.speechSynthesis.speak(utter);
      } catch {
        this.finishActive(seq);
        return;
      }

      // If iOS Safari silently ignores async speak() (outside user gesture), unmute promptly after 1.6s!
      this.startProbeTimer = setTimeout(() => {
        if (seq !== this.speakSeq) return;
        if (!started && !window.speechSynthesis.speaking && !window.speechSynthesis.pending) {
          this.finishActive(seq);
        }
      }, 1600);

      // Hard upper bound watchdog so mic can NEVER remain muted forever
      const maxMs = Math.min(25_000, Math.max(4_500, clean.length * 140));
      this.watchdogTimer = setTimeout(() => this.finishActive(seq), maxMs);
    };

    // Avoid WebKit's same-tick cancel()+speak() deadlock by deferring 40ms when cancelling prior audio
    if (hadActive) {
      setTimeout(dispatchSpeak, 40);
    } else {
      dispatchSpeak();
    }
    return true;
  }
}

export const tts = new TtsManager();
