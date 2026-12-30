import { MicAbortedError, MicCapture } from "../audio/micCapture";
import { tts } from "../audio/tts";
import {
  REGISTER_CTRL_MASK,
  formatBytes,
  getLang,
  getRequiredPacksForPair,
  resolveAsrPlan,
  type PackDescriptor,
  type TranslationRegister,
} from "../registry/languages";
import { packStore } from "../storage/packStore";
import type { AsrEvent, AsrWord } from "../workers/asr.worker";
import { engineManager, type AsrEventEnvelope } from "./engineManager";
import {
  wordsToText,
  type AppState,
  type ConversationTurn,
  type SpeakerOverride,
} from "./types";

interface ActiveTurnCtx {
  id: number;
  sourceLang: string;
  targetLang: string;
  asrFile: string;
  preRoll: Float32Array[];
  chunks: Float32Array[];
  totalSamples: number;
  speechWindowSamples: number;
  speechStarted: boolean;
  voiceStreak: number;
  speechSamples: number;
  silenceAfterVoiceSamples: number;
  noiseFloor: number;
  committed: AsrWord[];
  open: AsrWord[];
  tail: AsrWord[];
  lidStep: number;
  lidBusy: boolean;
  lidConfirmed: boolean;
  lastLidAt: number;
  detectedConfidence?: number;
  lastDraftSrc: string;
  draftTimer: ReturnType<typeof setTimeout> | null;
  draftInFlight: boolean;
  replaying: boolean;
  finalizing: boolean;
}

const LID_CHECKS: Array<[number, number, number]> = [
  // [minSpeechWindowSec, minVadSpeechSec, minConfidence]
  [0.65, 0.42, 0.78],
  [1.35, 0.85, 0.68],
  [2.6, 1.5, 0.62],
];

const PRE_ROLL_CHUNKS = 12; // ~480 ms pre-roll so replay never clips the first syllable
const MAX_TURN_SAMPLES = 30 * 16000;
const SILENCE_FALLBACK_SAMPLES = Math.round(1.45 * 16000); // 1.45 s silence after speech
const MIN_SPEECH_FOR_FALLBACK = Math.round(0.42 * 16000);

function loadPref<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v !== null ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}

function savePref(key: string, val: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    // ignore private browsing quota errors
  }
}

export class ConversationController {
  private state: AppState;
  private listeners = new Set<(state: AppState) => void>();
  private mic = new MicCapture();
  private turnSeq = 0;
  private sessionGen = 0;
  private opChain: Promise<void> = Promise.resolve();
  private activeTurn: ActiveTurnCtx | null = null;
  private lastSpeakerLang: string | null = null;
  private downloadAbort: AbortController | null = null;
  private ttsMutedMic = false;
  private ttsUnmuteTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    const langA = loadPref<string>("nava.langA", "fa");
    let langB = loadPref<string>("nava.langB", "en");
    if (langA === langB) langB = langA === "en" ? "fa" : "en";

    this.state = {
      langA,
      langB,
      speakerOverride: "auto",
      register: loadPref<TranslationRegister>("nava.register", "casual"),
      splitMode: false,
      autoSpeak: loadPref<boolean>("nava.autoSpeak", false),
      continuousLoop: loadPref<boolean>("nava.continuousLoop", true),
      showMoreLanguages: loadPref<boolean>("nava.moreLangs", false),
      micState: "idle",
      activeSpeakingLang: null,
      holdMode: false,
      audioLevel: 0,
      statusText: "Checking offline packs…",
      errorText: null,
      turns: [],
      liveTurn: null,
      storage: null,
      downloads: {},
      bulkDownload: null,
      online: typeof navigator !== "undefined" ? navigator.onLine : true,
    };

    engineManager.onAsrEvents((env) => this.handleAsrEvents(env));

    if (typeof window !== "undefined") {
      window.addEventListener("online", () => this.patch({ online: true }));
      window.addEventListener("offline", () => this.patch({ online: false }));
    }
  }

  getState(): AppState {
    return this.state;
  }

  subscribe(fn: (s: AppState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const fn of this.listeners) fn(this.state);
  }

  private patch(partial: Partial<AppState>) {
    this.state = { ...this.state, ...partial };
    this.emit();
  }

  async init(): Promise<void> {
    const storage = await packStore.refresh();
    this.patch({ storage });
    this.refreshReadyStatus();
  }

  getMissingPacksForActivePair(): PackDescriptor[] {
    const cached = packStore.getCachedIds();
    return getRequiredPacksForPair(this.state.langA, this.state.langB, cached).filter(
      (p) => !cached.has(p.id)
    );
  }

  isActivePairReady(): boolean {
    return this.getMissingPacksForActivePair().length === 0;
  }

  private enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(fn, fn);
    this.opChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private clearTtsMute() {
    if (this.ttsUnmuteTimer !== null) {
      clearTimeout(this.ttsUnmuteTimer);
      this.ttsUnmuteTimer = null;
    }
    this.ttsMutedMic = false;
  }

  refreshReadyStatus() {
    if (this.state.micState !== "idle") return;
    const missing = this.getMissingPacksForActivePair();
    const a = getLang(this.state.langA);
    const b = getLang(this.state.langB);
    if (missing.length === 0) {
      const plan = resolveAsrPlan(this.state.langA, this.state.langB, packStore.getCachedIds());
      const badge = plan.combined ? "1 combined ASR" : "Smart swap ASR";
      this.patch({
        statusText: `Offline ready · ${a.code.toUpperCase()} ⇄ ${b.code.toUpperCase()} · ${badge}`,
      });
    } else {
      const total = missing.reduce((s, p) => s + p.bytes, 0);
      this.patch({
        statusText: `Download ${a.name} & ${b.name} packs (~${formatBytes(total)}) for offline use`,
      });
    }
  }

  unlockAudio() {
    this.mic.unlockAudioContext();
  }

  async setLanguages(langA: string, langB: string) {
    if (langA === langB) return;
    this.sessionGen++;
    this.mic.stop();
    tts.cancel();
    this.clearTtsMute();
    await this.enqueueOp(async () => {
      await this.doStopListening();
      this.lastSpeakerLang = null;
      savePref("nava.langA", langA);
      savePref("nava.langB", langB);
      this.patch({ langA, langB, errorText: null });
      this.refreshReadyStatus();
    });
  }

  async swapLanguages() {
    await this.setLanguages(this.state.langB, this.state.langA);
  }

  setSpeakerOverride(mode: SpeakerOverride) {
    this.mic.unlockAudioContext();
    this.patch({ speakerOverride: mode });
    if (this.state.micState !== "listening") return;

    void this.enqueueOp(async () => {
      if (this.getState().micState !== "listening" || !this.mic.isRunning()) return;
      const turn = this.activeTurn;
      if (mode === "auto") {
        if (turn && !turn.finalizing) {
          turn.lidConfirmed = false;
          turn.lidStep = 0;
        }
        this.updateListeningStatus();
        return;
      }

      const targetSrc = mode === "A" ? this.state.langA : this.state.langB;
      if (turn && !turn.finalizing && turn.sourceLang === targetSrc) {
        turn.lidConfirmed = true;
        this.updateListeningStatus();
        return;
      }

      // Cleanly finalize previous speaker's turn and open a fresh turn in targetSrc
      // (never mix two speakers' audio into the same turn.chunks buffer!)
      if (turn && !turn.finalizing) {
        await this.doFinalizeActiveTurn(true);
      } else if (this.mic.isRunning()) {
        await this.openNewTurn(targetSrc);
        this.updateListeningStatus();
      }
    });
  }

  setRegister(register: TranslationRegister) {
    savePref("nava.register", register);
    this.patch({ register });
  }

  setSplitMode(splitMode: boolean) {
    this.patch({ splitMode });
  }

  setAutoSpeak(autoSpeak: boolean) {
    savePref("nava.autoSpeak", autoSpeak);
    this.patch({ autoSpeak });
    if (!autoSpeak) {
      tts.cancel();
      this.clearTtsMute();
    }
  }

  setContinuousLoop(continuousLoop: boolean) {
    savePref("nava.continuousLoop", continuousLoop);
    this.patch({ continuousLoop });
  }

  setShowMoreLanguages(showMoreLanguages: boolean) {
    savePref("nava.moreLangs", showMoreLanguages);
    this.patch({ showMoreLanguages });
  }

  clearConversation() {
    tts.cancel();
    this.clearTtsMute();
    this.lastSpeakerLang = null;
    this.patch({ turns: [], liveTurn: null, errorText: null });
  }

  // ==================== Offline Pack Management ====================

  async downloadPacks(packs: PackDescriptor[]): Promise<boolean> {
    const cached = packStore.getCachedIds();
    const missing = packs.filter((p) => !cached.has(p.id));
    if (missing.length === 0) return true;

    this.downloadAbort?.abort();
    const abort = new AbortController();
    this.downloadAbort = abort;

    const totalBytes = missing.reduce((s, p) => s + p.bytes, 0);
    let completedBytes = 0;
    let completedCount = 0;

    this.patch({
      errorText: null,
      bulkDownload: {
        active: true,
        currentLabel: missing[0].label,
        doneBytes: 0,
        totalBytes,
        completedCount: 0,
        totalCount: missing.length,
      },
      statusText: `Downloading ${missing[0].label}…`,
    });

    try {
      for (const pack of missing) {
        if (abort.signal.aborted) return false;
        await packStore.downloadPack(
          pack,
          (progress) => {
            const downloads = { ...this.state.downloads, [pack.id]: progress };
            this.patch({
              downloads,
              statusText: `Downloading ${pack.label}…`,
              bulkDownload: {
                active: true,
                currentLabel: pack.label,
                doneBytes: completedBytes + progress.loaded,
                totalBytes,
                completedCount,
                totalCount: missing.length,
              },
            });
          },
          abort.signal
        );
        completedBytes += pack.bytes;
        completedCount++;
        const nextDownloads = { ...this.state.downloads };
        delete nextDownloads[pack.id];
        const storage = await packStore.refresh();
        this.patch({ downloads: nextDownloads, storage });
      }
      this.patch({ bulkDownload: null });
      this.refreshReadyStatus();
      return true;
    } catch (err) {
      const aborted = abort.signal.aborted;
      const storage = await packStore.refresh();
      this.patch({
        downloads: {},
        bulkDownload: null,
        storage,
        errorText: aborted
          ? null
          : err instanceof Error
            ? err.message
            : "Download failed",
      });
      this.refreshReadyStatus();
      return false;
    } finally {
      if (this.downloadAbort === abort) this.downloadAbort = null;
    }
  }

  async downloadActivePair(): Promise<boolean> {
    const missing = this.getMissingPacksForActivePair();
    return this.downloadPacks(missing);
  }

  cancelDownloads() {
    this.downloadAbort?.abort();
  }

  async deletePack(packId: string) {
    if (this.state.micState !== "idle") {
      await this.stopListening();
    }
    engineManager.invalidatePack(packId);
    await packStore.deletePack(packId);
    const storage = await packStore.refresh();
    this.patch({ storage });
    this.refreshReadyStatus();
  }

  async deletePacks(packIds: string[]) {
    if (this.state.micState !== "idle") {
      await this.stopListening();
    }
    for (const id of packIds) {
      engineManager.invalidatePack(id);
      await packStore.deletePack(id);
    }
    const storage = await packStore.refresh();
    this.patch({ storage });
    this.refreshReadyStatus();
  }

  async clearAllPacks() {
    if (this.state.micState !== "idle") {
      await this.stopListening();
    }
    for (const id of packStore.getCachedIds()) {
      engineManager.invalidatePack(id);
    }
    await packStore.clearAll();
    const storage = await packStore.refresh();
    this.patch({ storage });
    this.refreshReadyStatus();
  }

  // ==================== Live Voice Conversation Pipeline ====================

  private pickInitialTurnLang(): string {
    if (this.state.speakerOverride === "A") return this.state.langA;
    if (this.state.speakerOverride === "B") return this.state.langB;
    // In face-to-face Auto mode, predict the opposite speaker replies next
    if (this.lastSpeakerLang === this.state.langA) return this.state.langB;
    if (this.lastSpeakerLang === this.state.langB) return this.state.langA;
    return this.state.langA;
  }

  private otherLang(code: string): string {
    return code === this.state.langA ? this.state.langB : this.state.langA;
  }

  async startListening(holdMode = false): Promise<void> {
    // Synchronously unlock iOS AudioContext inside user gesture before entering serialized queue
    this.mic.unlockAudioContext();
    tts.cancel();
    this.clearTtsMute();

    const myGen = ++this.sessionGen;
    await this.enqueueOp(async () => {
      if (myGen !== this.sessionGen) return;
      if (this.getState().micState !== "idle") return;

      if (!this.isActivePairReady()) {
        const ok = await this.downloadActivePair();
        if (!ok || myGen !== this.sessionGen) return;
      }

      this.patch({
        micState: "preparing",
        holdMode,
        errorText: null,
        statusText: "Loading on-device engines…",
      });

      try {
        const initLang = this.pickInitialTurnLang();
        await engineManager.preparePair(this.state.langA, this.state.langB, initLang);
        if (myGen !== this.sessionGen || this.getState().micState !== "preparing") return;

        await this.openNewTurn(initLang);
        if (myGen !== this.sessionGen || this.getState().micState !== "preparing") {
          this.activeTurn = null;
          return;
        }

        await this.mic.start({
          onChunk: ({ pcm, rms }) => this.onMicChunk(pcm, rms),
          onError: (err) => {
            this.patch({ errorText: err.message });
            void this.stopListening();
          },
        });

        if (myGen !== this.sessionGen || !this.mic.isRunning()) {
          this.mic.stop();
          return;
        }

        this.updateListeningStatus();
      } catch (err) {
        this.mic.stop();
        this.activeTurn = null;
        const aborted = err instanceof MicAbortedError || myGen !== this.sessionGen;
        this.patch({
          micState: "idle",
          activeSpeakingLang: null,
          holdMode: false,
          audioLevel: 0,
          liveTurn: null,
          errorText: aborted ? null : err instanceof Error ? err.message : String(err),
        });
        this.refreshReadyStatus();
      }
    });
  }

  private updateListeningStatus() {
    if (!this.mic.isRunning()) return;
    const mode = this.state.speakerOverride;
    const a = getLang(this.state.langA).code.toUpperCase();
    const b = getLang(this.state.langB).code.toUpperCase();
    const srcLang = this.activeTurn?.sourceLang ?? null;
    const src = srcLang ? getLang(srcLang).name : "";
    const statusText =
      mode === "auto"
        ? `Listening · Auto (${a} / ${b})`
        : `Listening · ${src}`;
    this.patch({ micState: "listening", activeSpeakingLang: srcLang, statusText });
  }

  /**
   * Face-to-face Split Mode tap-a-pane shortcut (fully serialized via enqueueOp):
   * - Idle -> locks that side's language and starts listening immediately.
   * - Listening on the OTHER side (or Auto) -> finishes current turn and seamlessly opens a fresh turn on the tapped side.
   * - Already listening on THIS same side -> finishes & translates immediately and stops listening.
   */
  async tapPaneToSpeak(side: "A" | "B"): Promise<void> {
    this.mic.unlockAudioContext();
    tts.cancel();
    this.clearTtsMute();

    const preState = this.getState();
    if (preState.micState === "idle") {
      this.patch({ speakerOverride: side, errorText: null });
      await this.startListening(false);
      return;
    }

    if (preState.micState === "listening" && preState.speakerOverride === side) {
      await this.stopListening();
      return;
    }

    await this.enqueueOp(async () => {
      const st = this.getState();
      const targetLang = side === "A" ? st.langA : st.langB;
      if (st.micState === "idle") {
        this.patch({ speakerOverride: side, errorText: null });
        // Start listening directly inside this serialized op
        const myGen = ++this.sessionGen;
        if (!this.isActivePairReady()) {
          const ok = await this.downloadActivePair();
          if (!ok || myGen !== this.sessionGen) return;
        }
        this.patch({ micState: "preparing", holdMode: false, statusText: "Loading on-device engines…" });
        await engineManager.preparePair(st.langA, st.langB, targetLang);
        if (myGen !== this.sessionGen) return;
        await this.openNewTurn(targetLang);
        await this.mic.start({
          onChunk: ({ pcm, rms }) => this.onMicChunk(pcm, rms),
          onError: (err) => {
            this.patch({ errorText: err.message });
            void this.stopListening();
          },
        });
        if (myGen !== this.sessionGen || !this.mic.isRunning()) {
          this.mic.stop();
          return;
        }
        this.updateListeningStatus();
        return;
      }

      if (st.micState !== "listening" || !this.mic.isRunning()) return;
      if (st.speakerOverride === side) {
        await this.doStopListening();
        return;
      }

      // Switching directly from the other speaker (or Auto):
      this.patch({ speakerOverride: side, errorText: null });
      if (this.activeTurn && !this.activeTurn.finalizing) {
        await this.doFinalizeActiveTurn(true);
      } else if (this.mic.isRunning()) {
        await this.openNewTurn(targetLang);
        this.updateListeningStatus();
      }
    });
  }

  private async openNewTurn(sourceLang: string): Promise<void> {
    const plan = resolveAsrPlan(this.state.langA, this.state.langB, packStore.getCachedIds());
    const file = plan.fileForLang[sourceLang] || plan.files[0];
    const id = ++this.turnSeq;
    const targetLang = this.otherLang(sourceLang);

    // Wait for ASR worker to genuinely create the session BEFORE assigning activeTurn
    // so audio chunks are never pushed against an unready or mismatched sessionTurnId!
    await engineManager.startAsrTurn(file, sourceLang, id);

    const turn: ActiveTurnCtx = {
      id,
      sourceLang,
      targetLang,
      asrFile: file,
      preRoll: [],
      chunks: [],
      totalSamples: 0,
      speechWindowSamples: 0,
      speechStarted: false,
      voiceStreak: 0,
      speechSamples: 0,
      silenceAfterVoiceSamples: 0,
      noiseFloor: 0.003,
      committed: [],
      open: [],
      tail: [],
      lidStep: 0,
      lidBusy: false,
      lidConfirmed: this.state.speakerOverride !== "auto",
      lastLidAt: 0,
      lastDraftSrc: "",
      draftTimer: null,
      draftInFlight: false,
      replaying: false,
      finalizing: false,
    };
    this.activeTurn = turn;
  }

  private beginTurnSpeech(turn: ActiveTurnCtx) {
    if (turn.speechStarted) return;
    turn.speechStarted = true;
    for (const c of turn.preRoll) {
      if (turn.totalSamples < MAX_TURN_SAMPLES) {
        turn.chunks.push(c);
        turn.totalSamples += c.length;
      }
    }
    turn.preRoll = [];
  }

  private onMicChunk(pcm: Float32Array, rms: number) {
    // Smooth normalized audio level for live volume ring (0..1)
    const target = Math.min(1, Math.pow(rms * 6.5, 0.72));
    const smoothed = this.state.audioLevel * 0.55 + target * 0.45;
    if (Math.abs(smoothed - this.state.audioLevel) > 0.015) {
      this.patch({ audioLevel: smoothed });
    }

    // Pause audio ingestion while device TTS is speaking to prevent self-transcription
    if (this.ttsMutedMic || tts.isSpeaking()) return;

    const turn = this.activeTurn;
    if (!turn || turn.finalizing || this.state.micState !== "listening") return;

    // Gentle adaptive noise floor (capped at 0.006 so it can never ratchet above quiet speech!)
    const voiceThr = Math.max(0.0028, turn.noiseFloor * 2.1);
    const isVoice = rms > voiceThr;

    if (!turn.speechStarted) {
      if (isVoice) {
        turn.voiceStreak++;
        if (turn.voiceStreak >= 2) {
          this.beginTurnSpeech(turn);
          turn.speechSamples += pcm.length;
        } else {
          turn.preRoll.push(pcm.slice());
          if (turn.preRoll.length > PRE_ROLL_CHUNKS) turn.preRoll.shift();
        }
      } else {
        turn.voiceStreak = 0;
        turn.noiseFloor = turn.noiseFloor * 0.96 + Math.min(rms, 0.006) * 0.04;
        turn.preRoll.push(pcm.slice());
        if (turn.preRoll.length > PRE_ROLL_CHUNKS) turn.preRoll.shift();
      }
    }

    if (turn.speechStarted) {
      if (turn.totalSamples < MAX_TURN_SAMPLES) {
        turn.chunks.push(pcm.slice());
        turn.totalSamples += pcm.length;
        turn.speechWindowSamples += pcm.length;
      }
      if (isVoice) {
        turn.speechSamples += pcm.length;
        turn.silenceAfterVoiceSamples = 0;
      } else {
        turn.silenceAfterVoiceSamples += pcm.length;
      }

      // Self-heal if a stray noise (<0.42s) tripped speechStarted without producing any transcript
      if (
        turn.speechSamples < MIN_SPEECH_FOR_FALLBACK &&
        turn.silenceAfterVoiceSamples >= 2 * 16000 &&
        this.getTurnTranscript(turn).length === 0
      ) {
        turn.speechStarted = false;
        turn.voiceStreak = 0;
        turn.speechSamples = 0;
        turn.speechWindowSamples = 0;
        turn.silenceAfterVoiceSamples = 0;
        turn.chunks = [];
        turn.totalSamples = 0;
        turn.lidStep = 0;
        turn.lidConfirmed = this.state.speakerOverride !== "auto";
      }
    }

    if (!turn.replaying) {
      engineManager.pushAudio(pcm, turn.id);
    }

    if (this.state.speakerOverride === "auto" && turn.speechStarted && !turn.replaying) {
      this.maybeRunLiveLid(turn);
    }

    // Auto-rollover at 30s continuous speech OR 1.45s silence after speech
    const hitMaxWindow = turn.speechStarted && turn.totalSamples >= MAX_TURN_SAMPLES;
    const hitSilence =
      turn.speechStarted &&
      turn.speechSamples >= MIN_SPEECH_FOR_FALLBACK &&
      turn.silenceAfterVoiceSamples >= SILENCE_FALLBACK_SAMPLES;

    if (
      (hitMaxWindow || hitSilence) &&
      !turn.replaying &&
      !turn.finalizing &&
      !this.state.holdMode
    ) {
      if (this.state.continuousLoop) {
        void this.finalizeActiveTurn(true);
      } else {
        void this.stopListening();
      }
    }
  }

  private concatChunks(chunks: Float32Array[], totalSamples: number): Float32Array {
    const out = new Float32Array(totalSamples);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    return out;
  }

  private maybeRunLiveLid(turn: ActiveTurnCtx) {
    if (turn.lidBusy || turn.finalizing || turn.replaying || turn.lidStep >= LID_CHECKS.length) return;
    const now = performance.now();
    if (now - turn.lastLidAt < 320) return;

    const [minAudioSec, minSpeechSec, minConf] = LID_CHECKS[turn.lidStep];
    // Use speechWindowSamples (excluding pre-roll silence) so LID fires after real speech!
    if (turn.speechWindowSamples < minAudioSec * 16000) return;

    turn.lidBusy = true;
    turn.lastLidAt = now;
    const pcm = this.concatChunks(turn.chunks, turn.totalSamples);

    engineManager
      .detectPair(pcm, this.state.langA, this.state.langB)
      .then((res) => {
        turn.lidBusy = false;
        if (this.activeTurn !== turn || turn.finalizing || turn.replaying) return;
        if (res.speechSec < minSpeechSec || !res.winner) return;
        if (typeof res.pairMass === "number" && res.pairMass < 0.08) return;

        turn.lidStep++;
        if (res.confidence < minConf) return;

        turn.detectedConfidence = res.confidence;
        if (res.winner === turn.sourceLang) {
          turn.lidConfirmed = true;
          this.syncLiveTurnBubble(turn);
          return;
        }
        if (turn.lidConfirmed && res.confidence < 0.85) return;

        turn.lidConfirmed = true;
        void this.switchTurnLanguage(turn, res.winner, res.confidence);
      })
      .catch(() => {
        turn.lidBusy = false;
      });
  }

  private async switchTurnLanguage(
    turn: ActiveTurnCtx,
    newSourceLang: string,
    confidence: number
  ) {
    if (this.activeTurn !== turn || turn.finalizing || turn.replaying) return;
    const plan = resolveAsrPlan(this.state.langA, this.state.langB, packStore.getCachedIds());
    const newFile = plan.fileForLang[newSourceLang] || plan.files[0];

    turn.replaying = true;
    turn.sourceLang = newSourceLang;
    turn.targetLang = this.otherLang(newSourceLang);
    turn.asrFile = newFile;
    turn.detectedConfidence = confidence;
    turn.lastDraftSrc = "";

    const swapping = engineManager.runtimeInfo.activeAsrModel !== newFile;
    if (swapping) {
      this.patch({ statusText: `Switching to ${getLang(newSourceLang).name}…` });
    }

    try {
      const res = await engineManager.replayAsrTurn(newFile, newSourceLang, turn.chunks, turn.id, false);
      if (this.activeTurn === turn && !turn.finalizing && !res.stale) {
        turn.committed = [];
        turn.open = [];
        turn.tail = [];
        this.applyEventsToLists(res.events, turn.committed, turn.open, turn.tail);
        const txt = this.getTurnTranscript(turn);
        this.syncLiveTurnBubble(turn);
        if (txt) this.scheduleDraftTranslation(turn, txt);
      }
    } finally {
      turn.replaying = false;
    }
    if (this.state.micState === "listening" && this.activeTurn === turn) {
      this.updateListeningStatus();
    }
  }

  private handleAsrEvents(env: AsrEventEnvelope) {
    const turn = this.activeTurn;
    if (!turn || turn.id !== env.turnId) return;

    if (env.reset) {
      turn.committed = [];
      turn.open = [];
      turn.tail = [];
    }

    let gotTurnEnd = false;
    for (const ev of env.events) {
      if (ev.type === "commit") {
        if (ev.words.length > 0) {
          turn.committed.push(...ev.words);
          // Models without an EOU head (e.g. TZF3 en-fa.tzf, en-ru-uk.tzf) signal end-of-turn
          // by emitting `commit` after Silero VAD's silence pause (~1.6s).
          if (!env.reset) gotTurnEnd = true;
        }
        turn.open = [];
        turn.tail = [];
      } else if (ev.type === "replace") {
        turn.committed = [...ev.words];
        turn.open = [];
        turn.tail = [];
      } else if (ev.type === "partial") {
        turn.open = ev.open;
        turn.tail = ev.tail;
      } else if (ev.type === "eou" && ev.p > 0.5) {
        gotTurnEnd = true;
      }
    }

    const fullText = this.getTurnTranscript(turn);
    if (fullText) {
      if (!turn.speechStarted) this.beginTurnSpeech(turn);
      // Real ASR words count as active speech so soft speakers aren't cut off and always finalize cleanly
      turn.silenceAfterVoiceSamples = 0;
      if (turn.speechSamples < MIN_SPEECH_FOR_FALLBACK) {
        turn.speechSamples = MIN_SPEECH_FOR_FALLBACK;
      }
      this.syncLiveTurnBubble(turn);
      this.scheduleDraftTranslation(turn, fullText);
    }

    // Automatic VAD end-of-turn finalization in continuous Tap mode!
    if (
      gotTurnEnd &&
      fullText.length > 0 &&
      !turn.finalizing &&
      !turn.replaying &&
      !this.state.holdMode &&
      this.state.micState === "listening"
    ) {
      if (this.state.continuousLoop) {
        void this.finalizeActiveTurn(true);
      } else {
        void this.stopListening();
      }
    }
  }

  private getTurnTranscript(turn: ActiveTurnCtx): string {
    return wordsToText([...turn.committed, ...turn.open, ...turn.tail]);
  }

  private syncLiveTurnBubble(turn: ActiveTurnCtx) {
    const stable = wordsToText([...turn.committed, ...turn.open]);
    const tail = wordsToText(turn.tail);
    const existing = this.state.liveTurn;
    const translation =
      existing && existing.id === turn.id && existing.targetLang === turn.targetLang
        ? existing.translation
        : "";

    this.patch({
      liveTurn: {
        id: turn.id,
        sourceLang: turn.sourceLang,
        targetLang: turn.targetLang,
        transcript: stable,
        partialTail: tail,
        translation,
        isLive: true,
        isTranslating: turn.draftInFlight,
        detectedConfidence: turn.detectedConfidence,
        createdAt: existing?.id === turn.id ? existing.createdAt : Date.now(),
      },
    });
  }

  private scheduleDraftTranslation(turn: ActiveTurnCtx, text: string) {
    if (text.length < 2 || text === turn.lastDraftSrc) return;
    if (turn.draftTimer) clearTimeout(turn.draftTimer);
    turn.draftTimer = setTimeout(() => {
      turn.draftTimer = null;
      if (this.activeTurn !== turn || turn.finalizing || turn.draftInFlight) return;
      const latest = this.getTurnTranscript(turn);
      if (!latest || latest === turn.lastDraftSrc) return;

      turn.lastDraftSrc = latest;
      turn.draftInFlight = true;
      const srcLang = turn.sourceLang;
      const tgtLang = turn.targetLang;
      const ctrlMask = REGISTER_CTRL_MASK[this.state.register];

      engineManager
        .translateText(srcLang, tgtLang, latest, {
          beam: 1, // Fast greedy streaming draft while speaking
          ctrlMask,
          onPartial: (partial) => {
            if (this.activeTurn !== turn || turn.finalizing || turn.targetLang !== tgtLang) return;
            if (this.state.liveTurn?.id === turn.id && this.state.liveTurn.targetLang === tgtLang) {
              this.patch({
                liveTurn: { ...this.state.liveTurn, translation: partial, isTranslating: true },
              });
            }
          },
        })
        .then((res) => {
          turn.draftInFlight = false;
          if (this.activeTurn !== turn || turn.finalizing || turn.targetLang !== tgtLang) return;
          if (this.state.liveTurn?.id === turn.id && this.state.liveTurn.targetLang === tgtLang) {
            this.patch({
              liveTurn: { ...this.state.liveTurn, translation: res.text, isTranslating: false },
            });
          }
        })
        .catch(() => {
          turn.draftInFlight = false;
        });
    }, 420);
  }

  private applyEventsToLists(events: AsrEvent[], committed: AsrWord[], open: AsrWord[], tail: AsrWord[]) {
    for (const ev of events) {
      if (ev.type === "commit") {
        committed.push(...ev.words);
        open.length = 0;
        tail.length = 0;
      } else if (ev.type === "replace") {
        committed.splice(0, committed.length, ...ev.words);
        open.length = 0;
        tail.length = 0;
      } else if (ev.type === "partial") {
        open.splice(0, open.length, ...ev.open);
        tail.splice(0, tail.length, ...ev.tail);
      }
    }
  }

  private finalizeActiveTurn(continueListening: boolean): Promise<void> {
    return this.enqueueOp(() => this.doFinalizeActiveTurn(continueListening));
  }

  private async doFinalizeActiveTurn(continueListening: boolean): Promise<void> {
    const turn = this.activeTurn;
    if (!turn || turn.finalizing) return;
    turn.finalizing = true;
    if (turn.draftTimer) {
      clearTimeout(turn.draftTimer);
      turn.draftTimer = null;
    }

    try {
      const tailEvents = continueListening
        ? await engineManager.finishAsrTurn(turn.id)
        : await engineManager.stopAsr(turn.id);
      this.applyEventsToLists(tailEvents, turn.committed, turn.open, turn.tail);

      // Final LID pass for short utterances OR when wrong-language ASR produced empty text
      const preTranscript = this.getTurnTranscript(turn);
      if (
        this.state.speakerOverride === "auto" &&
        (!turn.lidConfirmed || preTranscript.length === 0) &&
        turn.totalSamples >= 0.4 * 16000
      ) {
        try {
          const pcm = this.concatChunks(turn.chunks, turn.totalSamples);
          const res = await engineManager.detectPair(pcm, this.state.langA, this.state.langB);
          const detectedWinner = res.winner;
          const hasEnoughMass = typeof res.pairMass !== "number" || res.pairMass >= 0.08;
          if (detectedWinner && hasEnoughMass && res.speechSec >= 0.38 && res.confidence >= 0.6) {
            turn.detectedConfidence = res.confidence;
            if (detectedWinner !== turn.sourceLang) {
              const plan = resolveAsrPlan(this.state.langA, this.state.langB, packStore.getCachedIds());
              const file = plan.fileForLang[detectedWinner] || plan.files[0];
              turn.sourceLang = detectedWinner;
              turn.targetLang = this.otherLang(detectedWinner);
              turn.asrFile = file;
              turn.committed = [];
              turn.open = [];
              turn.tail = [];

              const replayed = await engineManager.replayAsrTurn(
                file,
                detectedWinner,
                turn.chunks,
                turn.id,
                true
              );
              if (!replayed.stale) {
                this.applyEventsToLists(replayed.events, turn.committed, turn.open, turn.tail);
              }
            }
          }
        } catch {
          // Keep current transcript if final LID check fails
        }
      }

      const finalTranscript = this.getTurnTranscript(turn).replace(/\.\.\.$/, "").trim();
      const draftTranslation =
        this.state.liveTurn?.id === turn.id && this.state.liveTurn.targetLang === turn.targetLang
          ? this.state.liveTurn.translation
          : "";

      if (this.activeTurn === turn) {
        this.activeTurn = null;
      }

      if (finalTranscript) {
        this.lastSpeakerLang = turn.sourceLang;
        const committedTurn: ConversationTurn = {
          id: turn.id,
          sourceLang: turn.sourceLang,
          targetLang: turn.targetLang,
          transcript: finalTranscript,
          partialTail: "",
          translation: draftTranslation,
          isLive: false,
          isTranslating: true,
          detectedConfidence: turn.detectedConfidence,
          createdAt: Date.now(),
        };
        this.patch({
          turns: [...this.state.turns, committedTurn],
          liveTurn: null,
        });
        void this.runFinalTranslation(committedTurn);
      } else {
        this.patch({ liveTurn: null });
      }
    } finally {
      if (this.activeTurn === turn) {
        this.activeTurn = null;
      }
      if (continueListening && this.mic.isRunning()) {
        try {
          const nextLang = this.pickInitialTurnLang();
          await this.openNewTurn(nextLang);
          if (this.mic.isRunning()) {
            this.updateListeningStatus();
          }
        } catch (err) {
          this.patch({
            errorText: err instanceof Error ? err.message : "Could not restart speech session",
          });
          await this.doStopListening();
        }
      }
    }
  }

  private async runFinalTranslation(turn: ConversationTurn) {
    const ctrlMask = REGISTER_CTRL_MASK[this.state.register];
    const updateTurn = (patch: Partial<ConversationTurn>) => {
      this.patch({
        turns: this.state.turns.map((t) => (t.id === turn.id ? { ...t, ...patch } : t)),
      });
    };

    try {
      const res = await engineManager.translateText(turn.sourceLang, turn.targetLang, turn.transcript, {
        beam: 4, // Highest quality batched beam for finalized bubble
        ctrlMask,
        onPartial: (partial) => updateTurn({ translation: partial, isTranslating: true }),
      });
      updateTurn({ translation: res.text, isTranslating: false, translateMs: res.ms });

      if (this.state.autoSpeak && res.text && tts.hasVoiceFor(turn.targetLang)) {
        this.speakText(res.text, turn.targetLang);
      }
    } catch (err) {
      updateTurn({ isTranslating: false });
      this.patch({
        errorText: err instanceof Error ? err.message : "Translation failed",
      });
    }
  }

  async stopListening(): Promise<void> {
    // Synchronously bump sessionGen & stop mic so any in-flight startListening aborts immediately
    this.sessionGen++;
    this.mic.stop();
    tts.cancel();
    this.clearTtsMute();

    await this.enqueueOp(() => this.doStopListening());
  }

  private async doStopListening(): Promise<void> {
    this.mic.stop();
    this.clearTtsMute();
    const hadTurn = this.activeTurn !== null && !this.activeTurn.finalizing;
    if (hadTurn) {
      this.patch({
        micState: "finalizing",
        holdMode: false,
        audioLevel: 0,
        statusText: "Finishing turn…",
      });
      await this.doFinalizeActiveTurn(false);
    }

    this.activeTurn = null;
    this.patch({
      micState: "idle",
      activeSpeakingLang: null,
      holdMode: false,
      audioLevel: 0,
      liveTurn: null,
    });
    this.refreshReadyStatus();
  }

  speakText(text: string, langCode: string) {
    tts.speak(text, langCode, {
      onStart: () => {
        if (this.ttsUnmuteTimer !== null) {
          clearTimeout(this.ttsUnmuteTimer);
          this.ttsUnmuteTimer = null;
        }
        this.ttsMutedMic = true;
      },
      onEnd: () => {
        // Brief 250ms echo tail guard before reopening mic forwarding (no DOM re-render needed)
        if (this.ttsUnmuteTimer !== null) clearTimeout(this.ttsUnmuteTimer);
        this.ttsUnmuteTimer = setTimeout(() => {
          this.ttsUnmuteTimer = null;
          this.ttsMutedMic = false;
        }, 250);
      },
    });
  }

  /** Silent / keyboard phrase translation using the exact same offline tinytranslate worker */
  async translateManualText(text: string, sourceSide?: "A" | "B"): Promise<void> {
    const clean = text.trim();
    if (!clean) return;

    if (!this.isActivePairReady()) {
      const ok = await this.downloadActivePair();
      if (!ok) return;
    }

    const src =
      sourceSide === "B"
        ? this.state.langB
        : sourceSide === "A"
          ? this.state.langA
          : this.state.speakerOverride === "B"
            ? this.state.langB
            : this.state.langA;
    const tgt = this.otherLang(src);

    const turn: ConversationTurn = {
      id: ++this.turnSeq,
      sourceLang: src,
      targetLang: tgt,
      transcript: clean,
      partialTail: "",
      translation: "",
      isLive: false,
      isTranslating: true,
      createdAt: Date.now(),
    };

    this.lastSpeakerLang = src;
    this.patch({ turns: [...this.state.turns, turn], errorText: null });
    await this.runFinalTranslation(turn);
  }
}

export const controller = new ConversationController();
