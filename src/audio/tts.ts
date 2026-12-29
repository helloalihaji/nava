// Native Web Speech Synthesis wrapper with safe voice detection per language.
// Only speaks when a native device voice actually exists for the target language.

import { getLang } from "../registry/languages";

class TtsManager {
  private voices: SpeechSynthesisVoice[] = [];
  private listeners = new Set<() => void>();
  private speaking = false;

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

    // Prefer local (offline-capable) native voice first!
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

  cancel() {
    this.speaking = false;
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }
    }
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

    this.cancel();
    const utter = new SpeechSynthesisUtterance(clean);
    utter.voice = voice;
    utter.lang = voice.lang || getLang(langCode).bcp47;
    utter.rate = 1.02;

    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      this.speaking = false;
      callbacks?.onEnd?.();
    };

    utter.onstart = () => {
      this.speaking = true;
      callbacks?.onStart?.();
    };
    utter.onend = done;
    utter.onerror = done;

    this.speaking = true;
    callbacks?.onStart?.();
    window.speechSynthesis.speak(utter);
    return true;
  }
}

export const tts = new TtsManager();
