import { tts } from "../../audio/tts";
import { engineManager } from "../../engine/engineManager";
import type { AppState } from "../../engine/types";
import {
  ASR_MODELS,
  LANGUAGES,
  asrPackId,
  formatBytes,
  getAsrPackDescriptor,
  getLang,
  getRequiredPacksForPair,
  getSharedPackDescriptors,
  getTranslatePackDescriptors,
  resolveAsrPlan,
  translatePackIds,
} from "../../registry/languages";
import { ICONS } from "../icons";

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
}

function progressBar(loaded: number, total: number): string {
  const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
  return `
    <div class="pack-progress">
      <div class="pack-progress-fill" style="width:${pct}%"></div>
    </div>
  `;
}

export function renderPackDrawer(state: AppState): string {
  const cachedPacks = state.storage?.packs || {};
  const cachedIds = new Set(Object.keys(cachedPacks));
  const missingPair = getRequiredPacksForPair(state.langA, state.langB, cachedIds).filter(
    (p) => !cachedIds.has(p.id)
  );
  const missingBytes = missingPair.reduce((s, p) => s + p.bytes, 0);
  const plan = resolveAsrPlan(state.langA, state.langB, cachedIds);
  const rt = engineManager.runtimeInfo;

  const langA = getLang(state.langA);
  const langB = getLang(state.langB);
  const hasVoiceA = tts.hasVoiceFor(state.langA);
  const hasVoiceB = tts.hasVoiceFor(state.langB);
  const voiceSummary =
    hasVoiceA && hasVoiceB
      ? `Voices ready for ${langA.name} & ${langB.name}`
      : hasVoiceA
        ? `Voice ready for ${langA.name} only`
        : hasVoiceB
          ? `Voice ready for ${langB.name} only`
          : "No native TTS voice detected for this pair";

  const sharedRows = getSharedPackDescriptors()
    .map((p) => {
      const stored = cachedPacks[p.id];
      const dl = state.downloads[p.id];
      return `
        <div class="pack-row">
          <div class="row-info">
            <div class="row-title">
              ${esc(p.label)}
              ${stored ? `<span class="tag ok">Offline</span>` : ""}
            </div>
            <div class="row-sub">
              ${dl ? `${formatBytes(dl.loaded)} / ${formatBytes(dl.total)}` : formatBytes(stored?.bytes ?? p.bytes)}
            </div>
            ${dl ? progressBar(dl.loaded, dl.total) : ""}
          </div>
          ${
            stored
              ? `<button class="pack-btn delete" data-delete-pack="${esc(p.id)}" aria-label="Delete ${esc(p.label)}" type="button">${ICONS.trash}</button>`
              : `<button class="pack-btn" data-download-pack="${esc(p.id)}" ${dl ? "disabled" : ""} type="button">${ICONS.download} ${dl ? "…" : "Get"}</button>`
          }
        </div>
      `;
    })
    .join("");

  const visibleLangs = state.showMoreLanguages ? LANGUAGES : LANGUAGES.filter((l) => l.featured);
  const visibleLangSet = new Set(visibleLangs.map((l) => l.code));

  const asrModelsToShow = ASR_MODELS.filter(
    (m) => m.langs.some((c) => visibleLangSet.has(c)) || asrPackId(m.file) in cachedPacks
  );

  const asrRows = asrModelsToShow
    .map((m) => {
      const desc = getAsrPackDescriptor(m.file);
      const stored = cachedPacks[desc.id];
      const dl = state.downloads[desc.id];
      const activeForPair = plan.files.includes(m.file);
      return `
        <div class="pack-row">
          <div class="row-info">
            <div class="row-title">
              ${esc(m.label)}
              ${activeForPair ? `<span class="tag accent">Active pair</span>` : ""}
              ${stored ? `<span class="tag ok">Offline</span>` : ""}
            </div>
            <div class="row-sub">
              ${esc(m.file)} · ${dl ? `${formatBytes(dl.loaded)} / ${formatBytes(dl.total)}` : formatBytes(stored?.bytes ?? m.bytes)}
              ${m.combinedPairHint ? ` · ${esc(m.combinedPairHint)}` : ""}
            </div>
            ${dl ? progressBar(dl.loaded, dl.total) : ""}
          </div>
          ${
            stored
              ? `<button class="pack-btn delete" data-delete-pack="${esc(desc.id)}" aria-label="Delete ${esc(m.file)}" type="button">${ICONS.trash}</button>`
              : `<button class="pack-btn" data-download-pack="${esc(desc.id)}" ${dl ? "disabled" : ""} type="button">${ICONS.download} ${dl ? "…" : "Get"}</button>`
          }
        </div>
      `;
    })
    .join("");

  const translateRows = visibleLangs
    .map((l) => {
      const descs = getTranslatePackDescriptors(l.code);
      const ids = translatePackIds(l.code);
      const storedCount = [ids.lang, ids.in, ids.out].filter((id) => id in cachedPacks).length;
      const allCached = storedCount === 3;
      const totalBytes = descs.reduce((s, d) => s + (cachedPacks[d.id]?.bytes ?? d.bytes), 0);

      let dlLoaded = 0;
      let dlTotal = 0;
      let downloading = false;
      for (const d of descs) {
        const dl = state.downloads[d.id];
        if (dl) {
          downloading = true;
          dlLoaded += dl.loaded;
          dlTotal += dl.total;
        } else if (d.id in cachedPacks) {
          dlLoaded += cachedPacks[d.id].bytes;
          dlTotal += cachedPacks[d.id].bytes;
        } else {
          dlTotal += d.bytes;
        }
      }

      const activeForPair = l.code === state.langA || l.code === state.langB;
      return `
        <div class="pack-row">
          <div class="row-info">
            <div class="row-title">
              <span>${esc(l.name)}</span>
              <span class="row-sub" dir="${l.dir}" lang="${esc(l.code)}">${esc(l.nativeName)}</span>
              ${activeForPair ? `<span class="tag accent">Active</span>` : ""}
              ${allCached ? `<span class="tag ok">Offline</span>` : ""}
            </div>
            <div class="row-sub">
              ${downloading ? `${formatBytes(dlLoaded)} / ${formatBytes(dlTotal)}` : `${formatBytes(totalBytes)} · 3 packs (${storedCount}/3)`}
            </div>
            ${downloading ? progressBar(dlLoaded, dlTotal) : ""}
          </div>
          ${
            allCached
              ? `<button class="pack-btn delete" data-delete-tr-lang="${esc(l.code)}" aria-label="Delete ${esc(l.name)} translation pack" type="button">${ICONS.trash}</button>`
              : `<button class="pack-btn" data-download-tr-lang="${esc(l.code)}" ${downloading ? "disabled" : ""} type="button">${ICONS.download} ${downloading ? "…" : "Get"}</button>`
          }
        </div>
      `;
    })
    .join("");

  const totalStored = state.storage?.totalBytes ?? 0;
  const backendLabel = state.storage?.backend === "opfs" ? "OPFS" : "IndexedDB";
  const persistedLabel = state.storage?.persisted ? "Persistent" : "Standard";
  const wasmMode = rt.crossOriginIsolated
    ? `Multi-Thread (${rt.asrThreads}T)`
    : "Single-Thread";

  return `
    <div class="sheet-backdrop" data-close-sheet="drawer">
      <div class="sheet" role="dialog" aria-modal="true" aria-label="Settings and Offline Packs">
        <div class="sheet-head">
          <h2 class="sheet-title">Settings & Offline Packs</h2>
          <button class="icon-btn" data-close-sheet="drawer" aria-label="Close" type="button">
            ${ICONS.close}
          </button>
        </div>
        <div class="sheet-body">
          <div>
            <p class="section-label">Conversation</p>
            <div class="card-group">
              <div class="setting-row">
                <div class="row-info">
                  <div class="row-title">Register</div>
                  <div class="row-sub">Casual is tuned for natural spoken conversation</div>
                </div>
                <div class="seg-control">
                  ${(["casual", "auto", "formal"] as const)
                    .map(
                      (r) =>
                        `<button class="seg-btn ${state.register === r ? "active" : ""}" data-set-register="${r}" type="button">${r[0].toUpperCase() + r.slice(1)}</button>`
                    )
                    .join("")}
                </div>
              </div>
              <div class="setting-row">
                <div class="row-info">
                  <div class="row-title">Auto-speak translation</div>
                  <div class="row-sub">${esc(voiceSummary)}</div>
                </div>
                <button class="switch ${state.autoSpeak ? "on" : ""}" data-toggle="autoSpeak" role="switch" aria-checked="${state.autoSpeak}" aria-label="Auto-speak translation" type="button"></button>
              </div>
              <div class="setting-row">
                <div class="row-info">
                  <div class="row-title">Continuous VAD loop</div>
                  <div class="row-sub">Auto-finalize each sentence and keep listening</div>
                </div>
                <button class="switch ${state.continuousLoop ? "on" : ""}" data-toggle="continuousLoop" role="switch" aria-checked="${state.continuousLoop}" aria-label="Continuous VAD loop" type="button"></button>
              </div>
              <div class="setting-row">
                <div class="row-info">
                  <div class="row-title">Extended languages</div>
                  <div class="row-sub">Show Turkish, Arabic, Ukrainian, Georgian, FR, DE, ES</div>
                </div>
                <button class="switch ${state.showMoreLanguages ? "on" : ""}" data-toggle="showMoreLanguages" role="switch" aria-checked="${state.showMoreLanguages}" aria-label="Extended languages" type="button"></button>
              </div>
            </div>
          </div>

          <div>
            <p class="section-label">Offline Storage & Runtime</p>
            <div class="card-group">
              <div class="setting-row">
                <div class="row-info">
                  <div class="row-title">
                    ${formatBytes(totalStored)} cached locally
                    <span class="tag ${state.storage?.persisted ? "ok" : ""}">${backendLabel} · ${persistedLabel}</span>
                  </div>
                  <div class="row-sub">WASM ${wasmMode} · Pair ASR: ${plan.combined ? "1 combined model" : "Smart single-slot swap"}</div>
                </div>
                ${
                  totalStored > 0
                    ? `<button class="pack-btn" data-action="clear-all-packs" type="button">Clear</button>`
                    : ""
                }
              </div>
              ${
                missingPair.length > 0
                  ? `
                <div class="setting-row">
                  <div class="row-info">
                    <div class="row-title">${esc(langA.name)} ⇄ ${esc(langB.name)}</div>
                    <div class="row-sub">${missingPair.length} ${missingPair.length === 1 ? "pack" : "packs"} missing (~${formatBytes(missingBytes)})</div>
                  </div>
                  ${
                    state.bulkDownload?.active
                      ? `<button class="pack-btn" data-action="cancel-downloads" type="button">Cancel</button>`
                      : `<button class="cta-btn" style="padding:8px 14px;font-size:12.5px;" data-action="download-active-pair" type="button">${ICONS.download} Download pair</button>`
                  }
                </div>
              `
                  : ""
              }
            </div>
          </div>

          <div>
            <p class="section-label">Shared Core Engines</p>
            <div class="card-group">${sharedRows}</div>
          </div>

          <div>
            <p class="section-label">Speech Recognition Models (tinyasr)</p>
            <div class="card-group">${asrRows}</div>
          </div>

          <div>
            <p class="section-label">Translation Language Packs (tinytranslate)</p>
            <div class="card-group">${translateRows}</div>
          </div>
        </div>
      </div>
    </div>
  `;
}
