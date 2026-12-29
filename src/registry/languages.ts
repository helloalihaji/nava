export type TextDir = "ltr" | "rtl";

export type TranslationRegister = "casual" | "auto" | "formal";

/** tinytranslate.h control bitmask values */
export const REGISTER_CTRL_MASK: Record<TranslationRegister, number> = {
  auto: 0,
  casual: 1 << 1, // TINYTRANSLATE_CTRL_INFORMAL
  formal: 1 << 2, // TINYTRANSLATE_CTRL_FORMAL
};

export interface LanguageDef {
  code: string;
  name: string;
  nativeName: string;
  dir: TextDir;
  bcp47: string;
  featured: boolean;
  /** Default ASR model file used when this language is paired with a language outside a shared combined model */
  defaultAsrModel: string;
  /** Exact language code passed to tinyasr_session_new */
  asrCode: string;
  /** Language code emitted by tinylid */
  lidCode: string;
  /** Translation pack byte sizes (compressed .gz) */
  translateBytes: {
    lang: number;
    in: number;
    out: number;
  };
}

export interface AsrModelDef {
  file: string;
  label: string;
  langs: string[];
  bytes: number;
  /** True when this model is preferred for a specific multi-language pair */
  combinedPairHint?: string;
}

export interface PackDescriptor {
  id: string;
  kind: "shared-asr" | "shared-translate" | "asr" | "translate";
  file: string;
  url: string;
  label: string;
  bytes: number;
  lang?: string;
  subKind?: "vad" | "lid" | "core" | "lang" | "in" | "out";
}

const DEFAULT_ASR_BASE =
  (import.meta.env.VITE_ASR_MODEL_BASE as string | undefined) ||
  "https://raw.githubusercontent.com/dkaraush/tinyasr/main/models/";

const DEFAULT_TRANSLATE_BASE =
  (import.meta.env.VITE_TRANSLATE_MODEL_BASE as string | undefined) ||
  "https://raw.githubusercontent.com/dkaraush/tinytranslate/main/models/";

export function getModelBases(): { asr: string; translate: string } {
  try {
    const customAsr = localStorage.getItem("nava.modelBase.asr");
    const customTr = localStorage.getItem("nava.modelBase.translate");
    return {
      asr: (customAsr || DEFAULT_ASR_BASE).replace(/\/?$/, "/"),
      translate: (customTr || DEFAULT_TRANSLATE_BASE).replace(/\/?$/, "/"),
    };
  } catch {
    return { asr: DEFAULT_ASR_BASE, translate: DEFAULT_TRANSLATE_BASE };
  }
}

export const SHARED_PACKS = {
  vad: {
    id: "asr:silero_vad.onnx.gz",
    file: "silero_vad.onnx.gz",
    label: "Silero VAD",
    bytes: 1_936_861,
  },
  lid: {
    id: "asr:tinylid.bin.gz",
    file: "tinylid.bin.gz",
    label: "TinyLID (Language ID)",
    bytes: 3_878_012,
  },
  translateCore: {
    id: "tr:core.ttpack.gz",
    file: "core.ttpack.gz",
    label: "TinyTranslate Core",
    bytes: 25_417_297,
  },
} as const;

export const ASR_MODELS: AsrModelDef[] = [
  {
    file: "en-fa.tzf.gz",
    label: "English + Persian",
    langs: ["en", "fa"],
    bytes: 30_111_631,
    combinedPairHint: "EN ⇄ FA · 1 model in RAM",
  },
  {
    file: "en-ru-uk.tzf.gz",
    label: "English + Russian",
    langs: ["en", "ru", "uk"],
    bytes: 33_400_935,
    combinedPairHint: "EN ⇄ RU · 1 model in RAM",
  },
  {
    file: "fa.tzf.gz",
    label: "Persian (Standalone)",
    langs: ["fa"],
    bytes: 35_815_700,
  },
  {
    file: "ka-hy.tzf.gz",
    label: "Armenian (+ Georgian)",
    langs: ["ka", "hy"],
    bytes: 36_813_389,
  },
  {
    file: "vi.tzf.gz",
    label: "Vietnamese",
    langs: ["vi"],
    bytes: 36_794_081,
  },
  // Extensible catalog — ready to enable without engine changes
  {
    file: "fr-de.tzf.gz",
    label: "French + German",
    langs: ["fr", "de"],
    bytes: 32_274_593,
    combinedPairHint: "FR ⇄ DE · 1 model in RAM",
  },
  {
    file: "en-es-it-pt.tzf.gz",
    label: "Spanish + Italian + Portuguese",
    langs: ["es", "it", "pt"],
    bytes: 32_201_841,
  },
  {
    file: "tr-az.tzf.gz",
    label: "Turkish + Azerbaijani",
    langs: ["tr", "az"],
    bytes: 31_313_514,
  },
  {
    file: "ar.tzf.gz",
    label: "Arabic",
    langs: ["ar"],
    bytes: 31_288_207,
  },
];

export const LANGUAGES: LanguageDef[] = [
  // First-class featured languages
  {
    code: "fa",
    name: "Persian",
    nativeName: "فارسی",
    dir: "rtl",
    bcp47: "fa-IR",
    featured: true,
    defaultAsrModel: "fa.tzf.gz",
    asrCode: "fa",
    lidCode: "fa",
    translateBytes: { lang: 3_387_800, in: 6_999_241, out: 7_398_815 },
  },
  {
    code: "en",
    name: "English",
    nativeName: "English",
    dir: "ltr",
    bcp47: "en-US",
    featured: true,
    defaultAsrModel: "en-ru-uk.tzf.gz",
    asrCode: "en",
    lidCode: "en",
    translateBytes: { lang: 3_379_341, in: 7_045_355, out: 7_479_962 },
  },
  {
    code: "ru",
    name: "Russian",
    nativeName: "Русский",
    dir: "ltr",
    bcp47: "ru-RU",
    featured: true,
    defaultAsrModel: "en-ru-uk.tzf.gz",
    asrCode: "ru",
    lidCode: "ru",
    translateBytes: { lang: 3_397_292, in: 7_020_295, out: 7_472_329 },
  },
  {
    code: "hy",
    name: "Armenian",
    nativeName: "Հայերեն",
    dir: "ltr",
    bcp47: "hy-AM",
    featured: true,
    defaultAsrModel: "ka-hy.tzf.gz",
    asrCode: "hy",
    lidCode: "hy",
    translateBytes: { lang: 3_405_815, in: 6_992_563, out: 7_440_826 },
  },
  {
    code: "vi",
    name: "Vietnamese",
    nativeName: "Tiếng Việt",
    dir: "ltr",
    bcp47: "vi-VN",
    featured: true,
    defaultAsrModel: "vi.tzf.gz",
    asrCode: "vi",
    lidCode: "vi",
    translateBytes: { lang: 3_367_444, in: 6_990_790, out: 7_433_852 },
  },
  // Extensible additional languages (toggleable in Settings)
  {
    code: "tr",
    name: "Turkish",
    nativeName: "Türkçe",
    dir: "ltr",
    bcp47: "tr-TR",
    featured: false,
    defaultAsrModel: "tr-az.tzf.gz",
    asrCode: "tr",
    lidCode: "tr",
    translateBytes: { lang: 3_386_264, in: 6_998_549, out: 7_404_933 },
  },
  {
    code: "ar",
    name: "Arabic",
    nativeName: "العربية",
    dir: "rtl",
    bcp47: "ar-SA",
    featured: false,
    defaultAsrModel: "ar.tzf.gz",
    asrCode: "ar",
    lidCode: "ar",
    translateBytes: { lang: 3_380_796, in: 7_006_533, out: 7_463_199 },
  },
  {
    code: "uk",
    name: "Ukrainian",
    nativeName: "Українська",
    dir: "ltr",
    bcp47: "uk-UA",
    featured: false,
    defaultAsrModel: "en-ru-uk.tzf.gz",
    asrCode: "uk",
    lidCode: "uk",
    translateBytes: { lang: 3_388_325, in: 7_006_911, out: 7_438_969 },
  },
  {
    code: "ka",
    name: "Georgian",
    nativeName: "ქართული",
    dir: "ltr",
    bcp47: "ka-GE",
    featured: false,
    defaultAsrModel: "ka-hy.tzf.gz",
    asrCode: "ka",
    lidCode: "ka",
    translateBytes: { lang: 3_402_812, in: 6_993_384, out: 7_437_504 },
  },
  {
    code: "fr",
    name: "French",
    nativeName: "Français",
    dir: "ltr",
    bcp47: "fr-FR",
    featured: false,
    defaultAsrModel: "fr-de.tzf.gz",
    asrCode: "fr",
    lidCode: "fr",
    translateBytes: { lang: 3_375_121, in: 7_010_033, out: 7_452_482 },
  },
  {
    code: "de",
    name: "German",
    nativeName: "Deutsch",
    dir: "ltr",
    bcp47: "de-DE",
    featured: false,
    defaultAsrModel: "fr-de.tzf.gz",
    asrCode: "de",
    lidCode: "de",
    translateBytes: { lang: 3_385_888, in: 7_011_897, out: 7_467_510 },
  },
  {
    code: "es",
    name: "Spanish",
    nativeName: "Español",
    dir: "ltr",
    bcp47: "es-ES",
    featured: false,
    defaultAsrModel: "en-es-it-pt.tzf.gz",
    asrCode: "es",
    lidCode: "es",
    translateBytes: { lang: 3_374_850, in: 7_002_879, out: 7_457_022 },
  },
];

export const LANG_MAP: Record<string, LanguageDef> = Object.fromEntries(
  LANGUAGES.map((l) => [l.code, l])
);

export const ASR_MODEL_MAP: Record<string, AsrModelDef> = Object.fromEntries(
  ASR_MODELS.map((m) => [m.file, m])
);

export function getLang(code: string): LanguageDef {
  return LANG_MAP[code] || LANGUAGES[0];
}

export interface PairAsrPlan {
  combined: boolean;
  /** Distinct ASR model files required for this pair (1 when combined, 2 when separate) */
  files: string[];
  /** Exact ASR model file for each language in the pair */
  fileForLang: Record<string, string>;
}

/**
 * Resolves the optimal ASR model plan for any two conversation languages.
 * Whenever a single combined model covers both languages (e.g. en-fa.tzf.gz or en-ru-uk.tzf.gz),
 * ONLY that single model is selected — halving downloads and keeping mobile Safari RAM safe.
 */
export function resolveAsrPlan(
  langA: string,
  langB: string,
  cachedIds?: Set<string>
): PairAsrPlan {
  // 1. Check for a combined model covering both languages simultaneously
  const shared = ASR_MODELS.find(
    (m) => m.langs.includes(langA) && m.langs.includes(langB)
  );
  if (shared) {
    return {
      combined: true,
      files: [shared.file],
      fileForLang: { [langA]: shared.file, [langB]: shared.file },
    };
  }

  // 2. Otherwise pick one model per language (reusing an already-cached compatible model if available)
  const pickFor = (code: string): string => {
    const def = getLang(code);
    if (cachedIds && !cachedIds.has(asrPackId(def.defaultAsrModel))) {
      const alt = ASR_MODELS.find(
        (m) => m.langs.includes(code) && cachedIds.has(asrPackId(m.file))
      );
      if (alt) return alt.file;
    }
    return def.defaultAsrModel;
  };

  const fileA = pickFor(langA);
  const fileB = pickFor(langB);
  const files = fileA === fileB ? [fileA] : [fileA, fileB];
  return {
    combined: fileA === fileB,
    files,
    fileForLang: { [langA]: fileA, [langB]: fileB },
  };
}

export function asrPackId(file: string): string {
  return `asr:${file}`;
}

export function translatePackIds(code: string): {
  lang: string;
  in: string;
  out: string;
} {
  return {
    lang: `tr:${code}.ttpack.gz`,
    in: `tr:${code}_in.ttpack.gz`,
    out: `tr:${code}_out.ttpack.gz`,
  };
}

export function getSharedPackDescriptors(): PackDescriptor[] {
  const bases = getModelBases();
  return [
    {
      id: SHARED_PACKS.vad.id,
      kind: "shared-asr",
      subKind: "vad",
      file: SHARED_PACKS.vad.file,
      url: bases.asr + SHARED_PACKS.vad.file,
      label: SHARED_PACKS.vad.label,
      bytes: SHARED_PACKS.vad.bytes,
    },
    {
      id: SHARED_PACKS.lid.id,
      kind: "shared-asr",
      subKind: "lid",
      file: SHARED_PACKS.lid.file,
      url: bases.asr + SHARED_PACKS.lid.file,
      label: SHARED_PACKS.lid.label,
      bytes: SHARED_PACKS.lid.bytes,
    },
    {
      id: SHARED_PACKS.translateCore.id,
      kind: "shared-translate",
      subKind: "core",
      file: SHARED_PACKS.translateCore.file,
      url: bases.translate + SHARED_PACKS.translateCore.file,
      label: SHARED_PACKS.translateCore.label,
      bytes: SHARED_PACKS.translateCore.bytes,
    },
  ];
}

export function getAsrPackDescriptor(file: string): PackDescriptor {
  const bases = getModelBases();
  const def = ASR_MODEL_MAP[file];
  return {
    id: asrPackId(file),
    kind: "asr",
    file,
    url: bases.asr + file,
    label: def ? def.label : file,
    bytes: def ? def.bytes : 35_000_000,
  };
}

export function getTranslatePackDescriptors(code: string): PackDescriptor[] {
  const bases = getModelBases();
  const def = getLang(code);
  const ids = translatePackIds(code);
  return [
    {
      id: ids.lang,
      kind: "translate",
      subKind: "lang",
      lang: code,
      file: `${code}.ttpack.gz`,
      url: `${bases.translate}${code}.ttpack.gz`,
      label: `${def.name} vocab`,
      bytes: def.translateBytes.lang,
    },
    {
      id: ids.in,
      kind: "translate",
      subKind: "in",
      lang: code,
      file: `${code}_in.ttpack.gz`,
      url: `${bases.translate}${code}_in.ttpack.gz`,
      label: `${def.name} encoder`,
      bytes: def.translateBytes.in,
    },
    {
      id: ids.out,
      kind: "translate",
      subKind: "out",
      lang: code,
      file: `${code}_out.ttpack.gz`,
      url: `${bases.translate}${code}_out.ttpack.gz`,
      label: `${def.name} decoder`,
      bytes: def.translateBytes.out,
    },
  ];
}

export function getRequiredPacksForPair(
  langA: string,
  langB: string,
  cachedIds?: Set<string>
): PackDescriptor[] {
  const plan = resolveAsrPlan(langA, langB, cachedIds);
  const list: PackDescriptor[] = [
    ...getSharedPackDescriptors(),
    ...plan.files.map(getAsrPackDescriptor),
    ...getTranslatePackDescriptors(langA),
    ...getTranslatePackDescriptors(langB),
  ];
  // Deduplicate by id
  const seen = new Set<string>();
  return list.filter((p) => {
    if (seen.has(p.id)) return false;
    seen.add(p.id);
    return true;
  });
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
