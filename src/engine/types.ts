import type { TranslationRegister } from "../registry/languages";
import type { DownloadProgress, StorageSummary } from "../storage/packStore";
import type { AsrWord } from "../workers/asr.worker";

export type SpeakerOverride = "auto" | "A" | "B";
export type MicState = "idle" | "preparing" | "listening" | "finalizing";

export interface ConversationTurn {
  id: number;
  sourceLang: string;
  targetLang: string;
  transcript: string;
  partialTail: string;
  translation: string;
  isLive: boolean;
  isTranslating: boolean;
  detectedConfidence?: number;
  translateMs?: number;
  createdAt: number;
}

export interface BulkDownloadState {
  active: boolean;
  currentLabel: string;
  doneBytes: number;
  totalBytes: number;
  completedCount: number;
  totalCount: number;
}

export interface AppState {
  langA: string;
  langB: string;
  speakerOverride: SpeakerOverride;
  register: TranslationRegister;
  splitMode: boolean;
  autoSpeak: boolean;
  continuousLoop: boolean;
  showMoreLanguages: boolean;
  micState: MicState;
  activeSpeakingLang: string | null;
  holdMode: boolean;
  audioLevel: number;
  statusText: string;
  errorText: string | null;
  turns: ConversationTurn[];
  liveTurn: ConversationTurn | null;
  storage: StorageSummary | null;
  downloads: Record<string, DownloadProgress>;
  bulkDownload: BulkDownloadState | null;
  online: boolean;
  ttsMutedMic: boolean;
}

export function wordsToText(words: AsrWord[]): string {
  let out = "";
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.text === "\n" || w.text === "\n\n") {
      out += w.text;
      continue;
    }
    if (out.length > 0 && !out.endsWith("\n") && !w.join) {
      out += " ";
    }
    out += w.text;
  }
  return out.trim();
}
