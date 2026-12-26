import type { GameView, InstanceView } from "./catalog";
import type { Locale } from "../i18n/ui";

// The ordering must remain identical across en/zh-Hans/ja: popularity first, English title as the universal tie breaker.
const englishCollator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
export const compareGames = (a: GameView, b: GameView): number =>
  (b.popularity ?? -1) - (a.popularity ?? -1) ||
  englishCollator.compare(a.titleByLocale.en, b.titleByLocale.en) ||
  a.slug.localeCompare(b.slug, "en");

const SERIES_SUFFIX_RE =
  /-(?:\d+|ii|iii|iv|v|fd|dx|hd|ex|plus|extra|final|remake|redux|definitive-edition|part-\d+|vol-\d+|episode-\d+|chapter-\d+)$/;

export const isVerifiedPlayable = (instance: InstanceView): boolean =>
  instance.available === true && !instance.needsReview;

export const hasPlayableInstance = (game: GameView): boolean =>
  game.instances.some(isVerifiedPlayable);

export const hasPlayableInstanceInLocale = (game: GameView, locale: string): boolean =>
  game.instances.some(
    (instance) => isVerifiedPlayable(instance) && instance.languages.includes(locale),
  );

const effectivePlayableLanguages = (game: GameView): Set<string> => {
  const verifiedInstances = game.instances.filter(isVerifiedPlayable);
  if (verifiedInstances.length > 0) {
    return new Set(verifiedInstances.flatMap((instance) => instance.languages));
  }
  return new Set(game.languages);
};

const jaccard = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const tag of a) {
    if (b.has(tag)) shared++;
  }
  if (shared === 0) return 0;
  return shared / (a.size + b.size - shared);
};

/**
 * Deterministic Union-Find clustering of games into series clusters using
 * explicit relations, shared 2-token slug prefixes, base-slug prefixes, and
 * common sequel/edition suffix stripping.
 */
export function buildSeriesClusters(games: readonly GameView[]): Map<string, string> {
  const parent = new Map(games.map((game) => [game.slug, game.slug]));
  const find = (slug: string): string => {
    let root = slug;
    while (parent.get(root) !== root) {
      root = parent.get(root)!;
    }
    let current = slug;
    while (parent.get(current) !== root) {
      const next = parent.get(current)!;
      parent.set(current, root);
      current = next;
    }
    return root;
  };
  const union = (a: string, b: string): void => {
    if (!parent.has(a) || !parent.has(b)) return;
    const rootA = find(a);
    const rootB = find(b);
    if (rootA === rootB) return;
    if (rootA < rootB) parent.set(rootB, rootA);
    else parent.set(rootA, rootB);
  };

  for (const game of games) {
    for (const relation of game.relations) {
      union(game.slug, relation.slug);
    }
  }

  const byKey = new Map<string, string>();
  const linkByKey = (key: string, slug: string): void => {
    const existing = byKey.get(key);
    if (existing) union(existing, slug);
    else byKey.set(key, slug);
  };

  const slugSet = new Set(games.map((game) => game.slug));
  for (const game of games) {
    const tokens = game.slug.split("-");
    if (tokens.length >= 2) {
      linkByKey("p2:" + tokens[0] + "-" + tokens[1], game.slug);
    }
    const stripped = game.slug.replace(SERIES_SUFFIX_RE, "");
    if (stripped !== game.slug && stripped.length >= 3) {
      linkByKey("base:" + stripped, game.slug);
    }
    if (game.slug.length >= 4) {
      linkByKey("base:" + game.slug, game.slug);
    }
    for (let i = 1; i < tokens.length; i++) {
      const prefix = tokens.slice(0, i).join("-");
      if (prefix.length >= 4 && slugSet.has(prefix)) {
        union(prefix, game.slug);
      }
    }
  }

  return new Map(games.map((game) => [game.slug, find(game.slug)]));
}

/**
 * Deterministic, locale-aware similar-game selection.
 * - Hard filters: excludes self and explicit relations, requires same age rating (nsfw)
 *   and at least one shared genre or theme tag.
 * - Ranking order: verified playable instance -> language tier (UI locale > shared game language > fallback)
 *   -> normalized Jaccard tag similarity (2:1 genre:theme weight) -> canonical compareGames tie-breaker.
 * - Diversity: caps recommendations to at most one entry per series cluster when alternatives exist.
 */
export function selectSimilarGames(
  games: readonly GameView[],
  game: GameView,
  locale: Locale = "en",
  limit = 4,
  seriesClusters?: ReadonlyMap<string, string>,
): GameView[] {
  if (limit <= 0 || (game.genres.length === 0 && game.themes.length === 0)) return [];

  const clusters = seriesClusters ?? buildSeriesClusters(games);
  const genres = new Set(game.genres);
  const themes = new Set(game.themes);
  const gameLanguages = effectivePlayableLanguages(game);
  const excludedSlugs = new Set([game.slug, ...game.relations.map((relation) => relation.slug)]);

  const scored: {
    game: GameView;
    playable: number;
    languageTier: number;
    tagScore: number;
    cluster: string;
  }[] = [];

  for (const other of games) {
    if (excludedSlugs.has(other.slug) || other.nsfw !== game.nsfw) continue;
    const genreScore = jaccard(genres, new Set(other.genres));
    const themeScore = jaccard(themes, new Set(other.themes));
    if (genreScore === 0 && themeScore === 0) continue;

    const otherLanguages = effectivePlayableLanguages(other);
    const playable = hasPlayableInstance(other) ? 1 : 0;
    let languageTier = 0;
    if (otherLanguages.has(locale)) {
      languageTier = 2;
    } else {
      for (const lang of otherLanguages) {
        if (gameLanguages.has(lang)) {
          languageTier = 1;
          break;
        }
      }
    }

    scored.push({
      game: other,
      playable,
      languageTier,
      tagScore: Math.round((genreScore * 2 + themeScore) * 1_000_000),
      cluster: clusters.get(other.slug) ?? other.slug,
    });
  }

  scored.sort(
    (a, b) =>
      b.playable - a.playable ||
      b.languageTier - a.languageTier ||
      b.tagScore - a.tagScore ||
      compareGames(a.game, b.game),
  );

  const selected: GameView[] = [];
  const seenClusters = new Set<string>();
  const deferred: GameView[] = [];

  for (const item of scored) {
    if (selected.length >= limit) break;
    if (!seenClusters.has(item.cluster)) {
      seenClusters.add(item.cluster);
      selected.push(item.game);
    } else {
      deferred.push(item.game);
    }
  }

  for (const fallback of deferred) {
    if (selected.length >= limit) break;
    selected.push(fallback);
  }

  return selected;
}
