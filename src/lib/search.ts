export type SearchEntry = {
  slug: string;
  href: string;
  title: string;
  originalTitle: string;
  aliases: string[];
  summary: string;
  genres: string[];
  themes: string[];
  languages: string[];
  nsfw: boolean | "unknown";
  searchText: string;
  coverUrl: string | null;
};

export type SearchFilterOptions = {
  language?: string;
  genre?: string;
  nsfw?: boolean;
};

const COMBINING_LATIN_DIACRITICS = /[\u0300-\u036f]/g;
const PUNCTUATION_AND_SYMBOLS = /[\p{P}\p{S}]+/gu;
const WHITESPACE = /[\s\u3000]+/g;

export function normalizeSearchText(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKC")
    .normalize("NFD")
    .replace(COMBINING_LATIN_DIACRITICS, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(PUNCTUATION_AND_SYMBOLS, " ")
    .replace(WHITESPACE, " ")
    .trim();
}

export function tokenizeSearchQuery(value: unknown): string[] {
  const normalized = normalizeSearchText(value);
  return normalized ? normalized.split(WHITESPACE) : [];
}

function rankSearchMatch(entry: SearchEntry, normalizedQuery: string, tokens: readonly string[]): 0 | 1 | 2 | 3 {
  const normalizedSlug = normalizeSearchText(entry.slug);
  const titleCandidates = [
    ...new Set(
      [entry.title, entry.originalTitle, ...(Array.isArray(entry.aliases) ? entry.aliases : [])]
        .map((candidate) => normalizeSearchText(candidate))
        .filter(Boolean),
    ),
  ];

  // Tier 0: Exact title, alias, or slug match.
  if (normalizedSlug === normalizedQuery || titleCandidates.some((candidate) => candidate === normalizedQuery)) {
    return 0;
  }

  // Tier 1: Title, alias, or slug prefix match.
  if (
    normalizedSlug.startsWith(normalizedQuery) ||
    titleCandidates.some((candidate) => candidate.startsWith(normalizedQuery))
  ) {
    return 1;
  }

  // Tier 2: Every query token matches within title, alias, or slug.
  if (
    tokens.every(
      (token) =>
        normalizedSlug.includes(token) || titleCandidates.some((candidate) => candidate.includes(token)),
    )
  ) {
    return 2;
  }

  // Tier 3: Developer, publisher, tag, or cross-field match.
  return 3;
}

export function searchCatalog<T extends SearchEntry>(
  index: readonly T[],
  query: string,
  { language = "", genre = "", nsfw = false }: SearchFilterOptions = {},
): T[] {
  const normalizedQuery = normalizeSearchText(query);
  const tokens = normalizedQuery ? normalizedQuery.split(WHITESPACE) : [];

  const filtered = index.filter(
    (item) =>
      (!language || item.languages.includes(language)) &&
      (!genre || item.genres.includes(genre) || item.themes.includes(genre)) &&
      (nsfw || item.nsfw === false),
  );

  if (tokens.length === 0) return filtered;

  const tiers: [T[], T[], T[], T[]] = [[], [], [], []];
  for (const item of filtered) {
    if (!tokens.every((token) => item.searchText.includes(token))) continue;
    const tier = rankSearchMatch(item, normalizedQuery, tokens);
    tiers[tier].push(item);
  }

  return [...tiers[0], ...tiers[1], ...tiers[2], ...tiers[3]];
}
