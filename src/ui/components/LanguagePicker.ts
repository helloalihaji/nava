import {
  LANGUAGES,
  asrPackId,
  translatePackIds,
  type LanguageDef,
} from "../../registry/languages";
import type { AppState } from "../../engine/types";
import { ICONS } from "../icons";

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
}

function isLangCached(lang: LanguageDef, state: AppState): boolean {
  const packs = state.storage?.packs;
  if (!packs) return false;
  const tIds = translatePackIds(lang.code);
  const trOk = tIds.lang in packs && tIds.in in packs && tIds.out in packs;
  const asrOk =
    asrPackId(lang.defaultAsrModel) in packs ||
    Object.keys(packs).some((id) => {
      if (!id.startsWith("asr:")) return false;
      const f = id.slice(4);
      if (lang.code === "en" && (f === "en-fa.tzf.gz" || f === "en-ru-uk.tzf.gz")) return true;
      if (lang.code === "fa" && (f === "en-fa.tzf.gz" || f === "fa.tzf.gz")) return true;
      return false;
    });
  return trOk && asrOk;
}

export function renderLanguagePicker(
  side: "A" | "B",
  state: AppState
): string {
  const current = side === "A" ? state.langA : state.langB;
  const other = side === "A" ? state.langB : state.langA;
  const list = state.showMoreLanguages ? LANGUAGES : LANGUAGES.filter((l) => l.featured);

  const items = list
    .map((l) => {
      const selected = l.code === current;
      const isOther = l.code === other;
      const cached = isLangCached(l, state);
      return `
        <button
          class="lang-option ${selected ? "selected" : ""}"
          data-pick-lang="${esc(l.code)}"
          data-pick-side="${side}"
          type="button"
        >
          <div class="lang-option-names">
            <span class="lang-native" dir="${l.dir}" lang="${esc(l.code)}">${esc(l.nativeName)}</span>
            <span class="lang-english">${esc(l.name)}</span>
            ${l.dir === "rtl" ? `<span class="tag">RTL</span>` : ""}
            ${isOther ? `<span class="tag">Swap</span>` : ""}
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            ${cached ? `<span class="ready-dot" title="Cached offline"></span>` : ""}
            ${selected ? ICONS.check : ""}
          </div>
        </button>
      `;
    })
    .join("");

  return `
    <div class="sheet-backdrop" data-close-sheet="picker">
      <div class="sheet" role="dialog" aria-modal="true" aria-label="Select Language ${side}">
        <div class="sheet-head">
          <h2 class="sheet-title">Language ${side}</h2>
          <button class="icon-btn" data-close-sheet="picker" aria-label="Close" type="button">
            ${ICONS.close}
          </button>
        </div>
        <div class="sheet-body">
          <div class="card-group">${items}</div>
        </div>
      </div>
    </div>
  `;
}
