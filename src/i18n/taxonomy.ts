export type TaxonomyLocale = "en" | "zh-Hans" | "ja";

const TAXONOMY_LOCALES: readonly TaxonomyLocale[] = ["en", "zh-Hans", "ja"];

export const TAXONOMY: Record<string, Record<TaxonomyLocale, string>> = {
  "rpg": { en: "RPG", "zh-Hans": "角色扮演", ja: "RPG" },
  "visual-novel": { en: "Visual novel", "zh-Hans": "视觉小说", ja: "ビジュアルノベル" },
  "horror": { en: "Horror", "zh-Hans": "恐怖", ja: "ホラー" },
  "fantasy": { en: "Fantasy", "zh-Hans": "奇幻", ja: "ファンタジー" },
  "adventure": { en: "Adventure", "zh-Hans": "冒险", ja: "アドベンチャー" },
  "puzzle": { en: "Puzzle", "zh-Hans": "解谜", ja: "パズル" },
  "drama": { en: "Drama", "zh-Hans": "剧情", ja: "ドラマ" },
  "comedy": { en: "Comedy", "zh-Hans": "喜剧", ja: "コメディ" },
  "romance": { en: "Romance", "zh-Hans": "恋爱", ja: "恋愛" },
  "mystery": { en: "Mystery", "zh-Hans": "悬疑", ja: "ミステリー" },
  "action": { en: "Action", "zh-Hans": "动作", ja: "アクション" },
  "simulation": { en: "Simulation", "zh-Hans": "模拟", ja: "シミュレーション" },
  "strategy": { en: "Strategy", "zh-Hans": "策略", ja: "ストラテジー" },
  "minigame": { en: "Minigame", "zh-Hans": "小游戏", ja: "ミニゲーム" },
  "other": { en: "Other", "zh-Hans": "其他", ja: "その他" },
  "sci-fi": { en: "Sci-fi", "zh-Hans": "科幻", ja: "SF" },
  "slice-of-life": { en: "Slice of life", "zh-Hans": "日常", ja: "日常" },
  "survival": { en: "Survival", "zh-Hans": "生存", ja: "サバイバル" },
  "educational": { en: "Educational", "zh-Hans": "教育", ja: "教育" },
  "experimental": { en: "Experimental", "zh-Hans": "实验性", ja: "実験的" },
  "full-game": { en: "Full game", "zh-Hans": "完整游戏", ja: "ゲーム本編" },
};

export const taxonomyLabel = (key: string, locale: TaxonomyLocale): string =>
  TAXONOMY[key]?.[locale] || key.replace(/-/g, " ");

export function taxonomySearchTerms(key: string): string[] {
  const spaced = key.replace(/-/g, " ");
  const localized = TAXONOMY[key]
    ? TAXONOMY_LOCALES.map((locale) => TAXONOMY[key][locale])
    : [];
  return [...new Set([key, spaced, ...localized].filter(Boolean))];
}
