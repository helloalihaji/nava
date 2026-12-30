import { tts } from "../audio/tts";
import { controller } from "../engine/conversationController";
import type { AppState, ConversationTurn, SpeakerOverride } from "../engine/types";
import {
  formatBytes,
  getAsrPackDescriptor,
  getLang,
  getSharedPackDescriptors,
  getTranslatePackDescriptors,
  translatePackIds,
  type TranslationRegister,
} from "../registry/languages";
import { renderLanguagePicker } from "./components/LanguagePicker";
import { renderPackDrawer } from "./components/PackDrawer";
import { ICONS } from "./icons";

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
}

function renderTurnCard(turn: ConversationTurn, state: AppState, copiedId: number | null): string {
  const src = getLang(turn.sourceLang);
  const tgt = getLang(turn.targetLang);
  const sideClass = turn.sourceLang === state.langA ? "side-a" : "side-b";
  const canSpeak = !turn.isLive && Boolean(turn.translation) && tts.hasVoiceFor(turn.targetLang);
  const isCopied = copiedId === turn.id;
  const confText =
    turn.detectedConfidence && state.speakerOverride === "auto"
      ? ` · ${Math.round(turn.detectedConfidence * 100)}%`
      : "";
  const speedText = !turn.isLive && turn.translateMs ? ` · ${Math.round(turn.translateMs)}ms` : "";

  return `
    <article class="turn-card ${sideClass} ${turn.isLive ? "live" : ""}" data-turn-id="${turn.id}">
      <div class="turn-meta">
        <div class="turn-badge">
          ${turn.isLive ? `<span class="live-dot"></span>` : ""}
          <span class="lang-tag">${esc(src.code)} → ${esc(tgt.code)}</span>
          <span>${esc(confText + speedText)}</span>
        </div>
        ${
          !turn.isLive
            ? `
          <div class="turn-actions">
            ${
              canSpeak
                ? `<button class="mini-btn" data-speak-turn="${turn.id}" aria-label="Speak translation" type="button">${ICONS.volume}</button>`
                : ""
            }
            <button class="mini-btn ${isCopied ? "copied" : ""}" data-copy-turn="${turn.id}" aria-label="Copy translation" type="button">
              ${isCopied ? ICONS.check : ICONS.copy}
            </button>
          </div>
        `
            : ""
        }
      </div>
      <div class="turn-src" dir="${src.dir}" lang="${esc(src.code)}">
        ${esc(turn.transcript)}${turn.partialTail ? ` <span class="tail">${esc(turn.partialTail)}</span>` : ""}
      </div>
      <div class="turn-divider"></div>
      <div class="turn-tgt ${!turn.translation ? "pending" : ""}" dir="${tgt.dir}" lang="${esc(tgt.code)}">
        ${turn.translation ? esc(turn.translation) : turn.isTranslating ? "Translating…" : "…"}
      </div>
    </article>
  `;
}

function paneHeading(code: string): string {
  const l = getLang(code);
  return l.nativeName.toLowerCase() === l.name.toLowerCase()
    ? l.name
    : `${l.nativeName} · ${l.name}`;
}

function renderSplitView(state: AppState): string {
  const langA = getLang(state.langA);
  const langB = getLang(state.langB);
  const latest = state.liveTurn || state.turns[state.turns.length - 1] || null;

  // Top pane faces Person B (rotated 180deg) -> shows Language B prominently
  // Bottom pane faces Person A (upright) -> shows Language A prominently
  const textForB = latest
    ? latest.targetLang === state.langB
      ? latest.translation || (latest.isTranslating ? "…" : "")
      : `${latest.transcript}${latest.partialTail ? " " + latest.partialTail : ""}`
    : "";
  const subForB = latest
    ? latest.targetLang === state.langB
      ? latest.transcript
      : latest.translation
    : "";

  const textForA = latest
    ? latest.targetLang === state.langA
      ? latest.translation || (latest.isTranslating ? "…" : "")
      : `${latest.transcript}${latest.partialTail ? " " + latest.partialTail : ""}`
    : "";
  const subForA = latest
    ? latest.targetLang === state.langA
      ? latest.transcript
      : latest.translation
    : "";

  const isListening = state.micState === "listening";
  const isPreparing = state.micState === "preparing" || state.micState === "finalizing";
  const lockedA = isListening && state.speakerOverride === "A";
  const lockedB = isListening && state.speakerOverride === "B";
  const autoListening = isListening && state.speakerOverride === "auto";
  const activeA = lockedA || (autoListening && state.activeSpeakingLang === state.langA);
  const activeB = lockedB || (autoListening && state.activeSpeakingLang === state.langB);

  const pillB = lockedB
    ? `<span class="split-live-pill active"><span class="live-dot"></span>Speaking · Tap to stop</span>`
    : autoListening
      ? `<span class="split-live-pill"><span class="live-dot"></span>Listening · Tap to speak</span>`
      : isListening
        ? `<span class="split-tap-pill">Tap to reply</span>`
        : `<span class="split-tap-pill">Tap to speak</span>`;

  const pillA = lockedA
    ? `<span class="split-live-pill active"><span class="live-dot"></span>Speaking · Tap to stop</span>`
    : autoListening
      ? `<span class="split-live-pill"><span class="live-dot"></span>Listening · Tap to speak</span>`
      : isListening
        ? `<span class="split-tap-pill">Tap to reply</span>`
        : `<span class="split-tap-pill">Tap to speak</span>`;

  return `
    <div class="split-stage">
      <section
        class="split-pane top ${activeB ? "is-speaking" : ""}"
        data-split-pane="B"
        role="button"
        tabindex="0"
        aria-label="Tap to speak ${esc(langB.name)}"
      >
        <div class="split-pane-head">
          <span class="who">${esc(paneHeading(state.langB))}</span>
          ${pillB}
        </div>
        <div class="split-hero ${!textForB ? "placeholder" : ""}" data-split-hero="B" dir="${langB.dir}" lang="${esc(langB.code)}">
          ${textForB ? esc(textForB) : esc(lockedB ? `Speak ${langB.name}…` : `Tap anywhere here to speak ${langB.name}`)}
        </div>
        <div class="split-sub" data-split-sub="B" dir="${langA.dir}" lang="${esc(langA.code)}">${subForB ? esc(subForB) : ""}</div>
      </section>

      <div class="split-center-bar">
        <div class="override-pill" role="group" aria-label="Speaker override">
          <button class="override-btn side-a ${state.speakerOverride === "A" ? "active" : ""}" data-override="A" type="button">${esc(langA.code.toUpperCase())}</button>
          <button class="override-btn ${state.speakerOverride === "auto" ? "active" : ""}" data-override="auto" type="button">Auto</button>
          <button class="override-btn side-b ${state.speakerOverride === "B" ? "active" : ""}" data-override="B" type="button">${esc(langB.code.toUpperCase())}</button>
        </div>

        <div class="record-wrap compact">
          <div class="vol-ring" data-vol-ring></div>
          <button
            class="record-btn ${isListening ? "listening" : ""} ${isPreparing ? "preparing" : ""}"
            data-record-btn
            aria-label="${isListening ? "Stop listening" : "Start listening"}"
            type="button"
          >
            ${isListening ? ICONS.stop : ICONS.mic}
          </button>
        </div>

        <div class="split-right-tools">
          <button
            class="tool-btn ${state.autoSpeak ? "active" : ""}"
            data-toggle="autoSpeak"
            aria-label="Toggle auto-speak"
            type="button"
          >
            ${state.autoSpeak ? ICONS.volume : ICONS.volumeOff}
          </button>
          <button class="pack-btn" data-action="toggle-split" type="button">Exit</button>
        </div>
      </div>
      ${state.errorText ? `<div class="split-error-bar">${esc(state.errorText)}</div>` : ""}

      <section
        class="split-pane bottom ${activeA ? "is-speaking" : ""}"
        data-split-pane="A"
        role="button"
        tabindex="0"
        aria-label="Tap to speak ${esc(langA.name)}"
      >
        <div class="split-pane-head">
          <span class="who">${esc(paneHeading(state.langA))}</span>
          ${pillA}
        </div>
        <div class="split-hero ${!textForA ? "placeholder" : ""}" data-split-hero="A" dir="${langA.dir}" lang="${esc(langA.code)}">
          ${textForA ? esc(textForA) : esc(lockedA ? `Speak ${langA.name}…` : `Tap anywhere here to speak ${langA.name}`)}
        </div>
        <div class="split-sub" data-split-sub="A" dir="${langB.dir}" lang="${esc(langB.code)}">${subForA ? esc(subForA) : ""}</div>
      </section>
    </div>
  `;
}

export function mountApp(root: HTMLElement) {
  let activeSheet: null | "drawer" | "pickA" | "pickB" = null;
  let showComposer = false;
  let composerDraft = "";
  let copiedId: number | null = null;
  let copiedTimer: ReturnType<typeof setTimeout> | null = null;
  let prevState: AppState | null = null;
  let autoScroll = true;

  // Tap + Hold-to-Talk & touch-preservation gesture state
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let holdTriggered = false;
  let downWhileListening = false;
  let pointerActive = false;
  let recordPointerId: number | null = null;
  let activeTouchIds = new Set<number>();
  let deferredFullRender = false;
  let paneDown: { pointerId: number; x: number; y: number } | null = null;

  const updateVolumeRing = (state: AppState) => {
    const ring = root.querySelector<HTMLElement>("[data-vol-ring]");
    if (!ring) return;
    const active = state.micState === "listening";
    const scale = active ? 1 + state.audioLevel * 0.58 : 1;
    const opacity = active ? 0.25 + state.audioLevel * 0.65 : 0;
    ring.style.transform = `scale(${scale.toFixed(3)})`;
    ring.style.opacity = opacity.toFixed(3);
  };

  const patchWhileHolding = (state: AppState) => {
    updateVolumeRing(state);
    const btn = root.querySelector<HTMLElement>("[data-record-btn]");
    const isListening = state.micState === "listening";
    const isPreparing = state.micState === "preparing" || state.micState === "finalizing";
    if (btn) {
      btn.classList.toggle("listening", isListening);
      btn.classList.toggle("preparing", isPreparing);
      btn.innerHTML = isListening ? ICONS.stop : ICONS.mic;
    }
    const statusEl = root.querySelector<HTMLElement>(".status-text");
    if (statusEl) {
      statusEl.classList.toggle("error", Boolean(state.errorText));
      statusEl.textContent = state.errorText || state.statusText;
    }
    const hintEl = root.querySelector<HTMLElement>(".record-hint");
    if (hintEl) {
      hintEl.textContent = isListening
        ? state.holdMode
          ? "Release to translate"
          : "Tap to stop · auto end-of-turn"
        : "Tap to converse · Hold to talk";
    }
    const threadEl = root.querySelector<HTMLElement>("[data-thread]");
    if (threadEl && (state.turns.length > 0 || state.liveTurn)) {
      threadEl.innerHTML = [
        ...state.turns.map((t) => renderTurnCard(t, state, copiedId)),
        ...(state.liveTurn ? [renderTurnCard(state.liveTurn, state, copiedId)] : []),
      ].join("");
      threadEl.scrollTop = threadEl.scrollHeight;
    }
    if (state.splitMode) {
      const latest = state.liveTurn || state.turns[state.turns.length - 1] || null;
      const heroB = root.querySelector<HTMLElement>('[data-split-hero="B"]');
      const subB = root.querySelector<HTMLElement>('[data-split-sub="B"]');
      const heroA = root.querySelector<HTMLElement>('[data-split-hero="A"]');
      const subA = root.querySelector<HTMLElement>('[data-split-sub="A"]');
      if (latest && heroA && heroB) {
        const textB =
          latest.targetLang === state.langB
            ? latest.translation || (latest.isTranslating ? "…" : "")
            : `${latest.transcript}${latest.partialTail ? " " + latest.partialTail : ""}`;
        const textA =
          latest.targetLang === state.langA
            ? latest.translation || (latest.isTranslating ? "…" : "")
            : `${latest.transcript}${latest.partialTail ? " " + latest.partialTail : ""}`;
        heroB.classList.toggle("placeholder", !textB);
        heroB.textContent = textB || `Speak ${getLang(state.langB).name}…`;
        heroA.classList.toggle("placeholder", !textA);
        heroA.textContent = textA || `Speak ${getLang(state.langA).name}…`;
        if (subB) subB.textContent = latest.targetLang === state.langB ? latest.transcript : latest.translation;
        if (subA) subA.textContent = latest.targetLang === state.langA ? latest.transcript : latest.translation;
      }
    }
  };

  const render = (state: AppState, force = false) => {
    // 1. Fast path FIRST: when ONLY audioLevel changed (25 Hz during speech), update volume ring without touching DOM!
    if (
      !force &&
      prevState &&
      prevState.audioLevel !== state.audioLevel &&
      prevState.micState === state.micState &&
      prevState.activeSpeakingLang === state.activeSpeakingLang &&
      prevState.turns === state.turns &&
      prevState.liveTurn === state.liveTurn &&
      prevState.statusText === state.statusText &&
      prevState.errorText === state.errorText &&
      prevState.downloads === state.downloads &&
      prevState.bulkDownload === state.bulkDownload &&
      prevState.storage === state.storage &&
      prevState.langA === state.langA &&
      prevState.langB === state.langB &&
      prevState.speakerOverride === state.speakerOverride &&
      prevState.splitMode === state.splitMode &&
      prevState.autoSpeak === state.autoSpeak &&
      prevState.register === state.register
    ) {
      prevState = state;
      updateVolumeRing(state);
      return;
    }

    // 2. Never tear down DOM via root.innerHTML while ANY finger is actively pressing a button or split pane
    //    (prevents iOS Safari from firing pointercancel on Hold-to-Talk or swallowing click on Split Panes!).
    if ((pointerActive || activeTouchIds.size > 0) && !force) {
      prevState = state;
      deferredFullRender = true;
      patchWhileHolding(state);
      return;
    }
    deferredFullRender = false;

    const prevThread = root.querySelector<HTMLElement>("[data-thread]");
    const prevSheetBody = root.querySelector<HTMLElement>(".sheet-body");
    const sheetScrollTop = prevSheetBody?.scrollTop ?? 0;
    const wasInputFocused = document.activeElement?.matches("[data-composer-input]");
    if (prevThread) {
      autoScroll =
        prevThread.scrollTop + prevThread.clientHeight >= prevThread.scrollHeight - 48;
    }

    prevState = state;

    const langA = getLang(state.langA);
    const langB = getLang(state.langB);
    const missing = controller.getMissingPacksForActivePair();
    const missingBytes = missing.reduce((s, p) => s + p.bytes, 0);
    const isListening = state.micState === "listening";
    const isPreparing = state.micState === "preparing" || state.micState === "finalizing";
    const hasTurns = state.turns.length > 0 || state.liveTurn !== null;
    const anyVoice = tts.hasVoiceFor(state.langA) || tts.hasVoiceFor(state.langB);

    const bulkPct =
      state.bulkDownload && state.bulkDownload.totalBytes > 0
        ? Math.min(100, Math.round((state.bulkDownload.doneBytes / state.bulkDownload.totalBytes) * 100))
        : 0;

    const composerSrcLang = state.speakerOverride === "B" ? langB : langA;

    const threadHtml = hasTurns
      ? [
          ...state.turns.map((t) => renderTurnCard(t, state, copiedId)),
          ...(state.liveTurn ? [renderTurnCard(state.liveTurn, state, copiedId)] : []),
        ].join("")
      : `
        <div class="empty-state">
          <div class="brand-mark"><img src="./icons/icon.svg" alt="Goftogoo" /></div>
          <h1 class="empty-title">Goftogoo</h1>
          <p class="empty-sub">
            100% offline face-to-face voice translator.<br />
            ${esc(langA.nativeName)} ⇄ ${esc(langB.nativeName)}
          </p>
          ${
            missing.length === 0
              ? `<div class="offline-chip">${ICONS.offline} Ready offline · Airplane Mode safe</div>`
              : state.bulkDownload?.active
                ? `<button class="cta-btn secondary" data-action="cancel-downloads" type="button">Cancel download (${bulkPct}%)</button>`
                : `<button class="cta-btn" data-action="download-active-pair" type="button">${ICONS.download} Download ${esc(langA.name)} & ${esc(langB.name)} (~${formatBytes(missingBytes)})</button>`
          }
        </div>
      `;

    const topBarHtml = `
      <header class="topbar">
        <div class="lang-bar" role="group" aria-label="Conversation languages">
          <button class="lang-pill side-a" data-open-sheet="pickA" type="button">
            <span class="dot"></span>
            <span dir="${langA.dir}" lang="${esc(langA.code)}">${esc(langA.nativeName)}</span>
          </button>
          <button class="swap-btn" data-action="swap-langs" aria-label="Swap languages" type="button">
            ${ICONS.swap}
          </button>
          <button class="lang-pill side-b" data-open-sheet="pickB" type="button">
            <span class="dot"></span>
            <span dir="${langB.dir}" lang="${esc(langB.code)}">${esc(langB.nativeName)}</span>
          </button>
        </div>
        <div class="top-actions">
          <button
            class="icon-btn ${state.splitMode ? "active" : ""}"
            data-action="toggle-split"
            aria-label="Face-to-Face Split Mode"
            title="Face-to-Face 180° Split Mode"
            type="button"
          >
            ${ICONS.split}
          </button>
          <button
            class="icon-btn"
            data-open-sheet="drawer"
            aria-label="Settings and Offline Packs"
            title="Settings & Offline Packs"
            type="button"
          >
            ${ICONS.settings}
            ${missing.length > 0 ? `<span class="badge-dot"></span>` : ""}
          </button>
        </div>
      </header>
    `;

    const dockHtml = state.splitMode
      ? ""
      : `
      <footer class="dock">
        <div class="status-row">
          <div class="status-text ${state.errorText ? "error" : ""}">
            ${esc(state.errorText || state.statusText)}
          </div>
          ${
            state.bulkDownload?.active
              ? `<div class="bulk-bar"><div class="bulk-bar-fill" style="width:${bulkPct}%"></div></div>`
              : ""
          }
        </div>

        ${
          showComposer
            ? `
          <form class="composer-bar" data-composer-form>
            <input
              type="text"
              data-composer-input
              dir="${composerSrcLang.dir}"
              lang="${esc(composerSrcLang.code)}"
              placeholder="Type in ${esc(composerSrcLang.name)}…"
              value="${esc(composerDraft)}"
              enterkeyhint="send"
              autocomplete="off"
            />
            <button class="composer-send" type="submit" aria-label="Translate">${ICONS.send}</button>
          </form>
        `
            : ""
        }

        <div class="controls-row">
          <div class="override-pill" role="group" aria-label="Spoken language mode">
            <button class="override-btn side-a ${state.speakerOverride === "A" ? "active" : ""}" data-override="A" type="button">${esc(langA.code.toUpperCase())}</button>
            <button class="override-btn ${state.speakerOverride === "auto" ? "active" : ""}" data-override="auto" type="button">Auto</button>
            <button class="override-btn side-b ${state.speakerOverride === "B" ? "active" : ""}" data-override="B" type="button">${esc(langB.code.toUpperCase())}</button>
          </div>

          <div class="record-wrap">
            <div class="vol-ring" data-vol-ring></div>
            <button
              class="record-btn ${isListening ? "listening" : ""} ${isPreparing ? "preparing" : ""}"
              data-record-btn
              aria-label="${isListening ? "Stop listening" : "Tap or hold to speak"}"
              type="button"
            >
              ${isListening ? ICONS.stop : ICONS.mic}
            </button>
          </div>

          <div class="dock-side-tools">
            <button
              class="tool-btn ${state.autoSpeak ? "active" : ""}"
              data-toggle="autoSpeak"
              aria-label="Toggle auto-speak"
              title="${anyVoice ? "Auto-speak translations" : "No native TTS voice detected"}"
              type="button"
            >
              ${state.autoSpeak ? ICONS.volume : ICONS.volumeOff}
            </button>
            <button
              class="tool-btn ${showComposer ? "active" : ""}"
              data-action="toggle-composer"
              aria-label="Type phrase"
              title="Type a phrase"
              type="button"
            >
              ${ICONS.keyboard}
            </button>
            ${
              hasTurns
                ? `<button class="tool-btn" data-action="clear-chat" aria-label="Clear conversation" title="Clear conversation" type="button">${ICONS.trash}</button>`
                : ""
            }
          </div>
        </div>

        <div class="record-hint">
          ${isListening ? (state.holdMode ? "Release to translate" : "Tap to stop · auto end-of-turn") : "Tap to converse · Hold to talk"}
        </div>
      </footer>
    `;

    const sheetHtml =
      activeSheet === "drawer"
        ? renderPackDrawer(state)
        : activeSheet === "pickA"
          ? renderLanguagePicker("A", state)
          : activeSheet === "pickB"
            ? renderLanguagePicker("B", state)
            : "";

    root.innerHTML = `
      ${topBarHtml}
      <main class="stage">
        ${state.splitMode ? renderSplitView(state) : `<div class="thread" data-thread>${threadHtml}</div>`}
      </main>
      ${dockHtml}
      ${sheetHtml}
    `;

    updateVolumeRing(state);

    const nextThread = root.querySelector<HTMLElement>("[data-thread]");
    if (nextThread && autoScroll) {
      nextThread.scrollTop = nextThread.scrollHeight;
    }
    const nextSheetBody = root.querySelector<HTMLElement>(".sheet-body");
    if (nextSheetBody && sheetScrollTop > 0) {
      nextSheetBody.scrollTop = sheetScrollTop;
    }
    if (wasInputFocused) {
      const inp = root.querySelector<HTMLInputElement>("[data-composer-input]");
      if (inp) {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    }
  };

  // ==================== Tap + Hold-to-Talk & Touch-Safe Gesture Handling ====================

  const resetAllPointers = () => {
    activeTouchIds.clear();
    paneDown = null;
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    if (pointerActive) {
      const wasHold = holdTriggered;
      pointerActive = false;
      recordPointerId = null;
      holdTriggered = false;
      if (wasHold) void controller.stopListening();
    }
    if (deferredFullRender) {
      deferredFullRender = false;
      render(controller.getState(), true);
    }
  };

  root.addEventListener("pointerdown", (ev) => {
    const target = ev.target as HTMLElement;
    activeTouchIds.add(ev.pointerId);

    const pane = target.closest<HTMLElement>("[data-split-pane]");
    if (pane && !target.closest("button")) {
      controller.unlockAudio();
      paneDown = { pointerId: ev.pointerId, x: ev.clientX, y: ev.clientY };
      return;
    }

    if (target.closest("[data-override], [data-action='swap-langs']")) {
      controller.unlockAudio();
    }

    const btn = target.closest("[data-record-btn]");
    if (!btn) return;
    ev.preventDefault();
    pointerActive = true;
    recordPointerId = ev.pointerId;
    holdTriggered = false;

    // Critical for iOS Safari: unlock AudioContext synchronously inside pointerdown
    controller.unlockAudio();

    const st = controller.getState();
    downWhileListening = st.micState === "listening" || st.micState === "preparing";

    if (!downWhileListening && st.micState === "idle") {
      holdTimer = setTimeout(() => {
        holdTimer = null;
        if (!pointerActive) return;
        holdTriggered = true;
        void controller.startListening(true);
      }, 320);
    }
  });

  const handlePointerEnd = (ev: PointerEvent) => {
    activeTouchIds.delete(ev.pointerId);

    if (paneDown && paneDown.pointerId === ev.pointerId) {
      // Keep paneDown briefly for the click event on the same tick, clear on next tick
      const ref = paneDown;
      setTimeout(() => {
        if (paneDown === ref) paneDown = null;
      }, 0);
    }

    if (pointerActive && (recordPointerId === null || ev.pointerId === recordPointerId)) {
      pointerActive = false;
      recordPointerId = null;
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
      if (downWhileListening) {
        void controller.stopListening();
      } else if (holdTriggered) {
        void controller.stopListening();
      } else {
        void controller.startListening(false);
      }
      deferredFullRender = false;
      render(controller.getState(), true);
      return;
    }

    // Flush any deferred render once touch lifts (scheduled after click fires)
    if (activeTouchIds.size === 0 && deferredFullRender) {
      setTimeout(() => {
        if (activeTouchIds.size === 0 && !pointerActive && deferredFullRender) {
          deferredFullRender = false;
          render(controller.getState(), true);
        }
      }, 0);
    }
  };

  window.addEventListener("pointerup", handlePointerEnd);
  window.addEventListener("pointercancel", handlePointerEnd);
  window.addEventListener("blur", resetAllPointers);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) resetAllPointers();
  });

  // ==================== Click & Form Delegation ====================

  root.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement;

    // Close sheet when clicking backdrop or close button
    const closeEl = target.closest<HTMLElement>("[data-close-sheet]");
    if (closeEl && (closeEl === target || closeEl.matches("button"))) {
      activeSheet = null;
      render(controller.getState(), true);
      return;
    }

    const openSheet = target.closest<HTMLElement>("[data-open-sheet]")?.dataset.openSheet;
    if (openSheet === "drawer" || openSheet === "pickA" || openSheet === "pickB") {
      activeSheet = openSheet;
      render(controller.getState(), true);
      return;
    }

    const pickBtn = target.closest<HTMLElement>("[data-pick-lang]");
    if (pickBtn) {
      const code = pickBtn.dataset.pickLang!;
      const side = pickBtn.dataset.pickSide as "A" | "B";
      const st = controller.getState();
      if (side === "A") {
        void controller.setLanguages(code, code === st.langB ? st.langA : st.langB);
      } else {
        void controller.setLanguages(code === st.langA ? st.langB : st.langA, code);
      }
      activeSheet = null;
      render(controller.getState(), true);
      return;
    }

    const overrideBtn = target.closest<HTMLElement>("[data-override]");
    if (overrideBtn) {
      controller.setSpeakerOverride(overrideBtn.dataset.override as SpeakerOverride);
      return;
    }

    const regBtn = target.closest<HTMLElement>("[data-set-register]");
    if (regBtn) {
      controller.setRegister(regBtn.dataset.setRegister as TranslationRegister);
      return;
    }

    const toggleEl = target.closest<HTMLElement>("[data-toggle]");
    if (toggleEl) {
      const key = toggleEl.dataset.toggle;
      const st = controller.getState();
      if (key === "autoSpeak") controller.setAutoSpeak(!st.autoSpeak);
      else if (key === "continuousLoop") controller.setContinuousLoop(!st.continuousLoop);
      else if (key === "showMoreLanguages") controller.setShowMoreLanguages(!st.showMoreLanguages);
      return;
    }

    const copyBtn = target.closest<HTMLElement>("[data-copy-turn]");
    if (copyBtn) {
      const id = Number(copyBtn.dataset.copyTurn);
      const turn = controller.getState().turns.find((t) => t.id === id);
      if (turn?.translation && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(turn.translation);
        copiedId = id;
        if (copiedTimer) clearTimeout(copiedTimer);
        copiedTimer = setTimeout(() => {
          copiedId = null;
          render(controller.getState(), false);
        }, 1400);
        render(controller.getState(), true);
      }
      return;
    }

    const speakBtn = target.closest<HTMLElement>("[data-speak-turn]");
    if (speakBtn) {
      const id = Number(speakBtn.dataset.speakTurn);
      const turn = controller.getState().turns.find((t) => t.id === id);
      if (turn?.translation) controller.speakText(turn.translation, turn.targetLang);
      return;
    }

    const dlPackBtn = target.closest<HTMLElement>("[data-download-pack]");
    if (dlPackBtn) {
      const id = dlPackBtn.dataset.downloadPack!;
      const shared = getSharedPackDescriptors().find((p) => p.id === id);
      if (shared) {
        void controller.downloadPacks([shared]);
      } else if (id.startsWith("asr:")) {
        void controller.downloadPacks([getAsrPackDescriptor(id.slice(4))]);
      }
      return;
    }

    const delPackBtn = target.closest<HTMLElement>("[data-delete-pack]");
    if (delPackBtn) {
      void controller.deletePack(delPackBtn.dataset.deletePack!);
      return;
    }

    const dlTrBtn = target.closest<HTMLElement>("[data-download-tr-lang]");
    if (dlTrBtn) {
      void controller.downloadPacks(getTranslatePackDescriptors(dlTrBtn.dataset.downloadTrLang!));
      return;
    }

    const delTrBtn = target.closest<HTMLElement>("[data-delete-tr-lang]");
    if (delTrBtn) {
      const ids = translatePackIds(delTrBtn.dataset.deleteTrLang!);
      void controller.deletePacks([ids.lang, ids.in, ids.out]);
      return;
    }

    const splitPane = target.closest<HTMLElement>("[data-split-pane]");
    if (splitPane && !target.closest("button")) {
      const moved =
        paneDown &&
        ev.detail > 0 &&
        (Math.abs(ev.clientX - paneDown.x) > 18 || Math.abs(ev.clientY - paneDown.y) > 18);
      paneDown = null;
      if (!moved) {
        const side = splitPane.dataset.splitPane as "A" | "B";
        void controller.tapPaneToSpeak(side);
      }
      return;
    }

    const action = target.closest<HTMLElement>("[data-action]")?.dataset.action;
    if (action === "swap-langs") void controller.swapLanguages();
    else if (action === "toggle-split") controller.setSplitMode(!controller.getState().splitMode);
    else if (action === "clear-chat") controller.clearConversation();
    else if (action === "download-active-pair") void controller.downloadActivePair();
    else if (action === "cancel-downloads") controller.cancelDownloads();
    else if (action === "clear-all-packs") void controller.clearAllPacks();
    else if (action === "toggle-composer") {
      showComposer = !showComposer;
      render(controller.getState(), true);
      if (showComposer) {
        root.querySelector<HTMLInputElement>("[data-composer-input]")?.focus();
      }
    }
  });

  root.addEventListener("input", (ev) => {
    const inp = (ev.target as HTMLElement).closest<HTMLInputElement>("[data-composer-input]");
    if (inp) composerDraft = inp.value;
  });

  root.addEventListener("submit", (ev) => {
    const form = (ev.target as HTMLElement).closest("[data-composer-form]");
    if (!form) return;
    ev.preventDefault();
    const txt = composerDraft.trim();
    if (!txt) return;
    composerDraft = "";
    render(controller.getState(), true);
    void controller.translateManualText(txt);
  });

  let lastVoiceKey = "";
  const voiceKey = (s: AppState) => `${tts.hasVoiceFor(s.langA)}:${tts.hasVoiceFor(s.langB)}`;

  controller.subscribe((s) => render(s));
  tts.onVoicesChanged(() => {
    const st = controller.getState();
    const k = voiceKey(st);
    if (k !== lastVoiceKey) {
      lastVoiceKey = k;
      render(st, false);
    }
  });
  lastVoiceKey = voiceKey(controller.getState());
  render(controller.getState(), true);
}
