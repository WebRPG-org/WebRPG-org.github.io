import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildSeriesClusters,
  hasPlayableInstance,
  selectSimilarGames,
} from "../src/data/similar-games.ts";
import { LOCALES, UI } from "../src/i18n/ui.ts";

const snapshot = JSON.parse(readFileSync(new URL("../.cache/catalog.json", import.meta.url), "utf8"));

const makeInstance = (languages = ["en"], overrides = {}) => ({
  type: "internal",
  id: "inst-" + languages.join("-"),
  title: "Default",
  languages,
  nsfw: false,
  playUrl: "https://webrpg.org/example/",
  coverUrl: null,
  available: true,
  needsReview: false,
  sourceRepoUrl: null,
  engine: "RPG Maker MV",
  forkName: "example",
  ...overrides,
});

const makeGame = (slug, overrides = {}) => {
  const languages = overrides.languages ?? ["en"];
  return {
    slug,
    schemaVersion: 1,
    originalTitle: slug,
    titleByLocale: { en: slug, "zh-Hans": slug, ja: slug },
    introductions: {
      en: { summary: "", overview: "", story: "", highlights: [], editorialStatus: "draft" },
      "zh-Hans": { summary: "", overview: "", story: "", highlights: [], editorialStatus: "draft" },
      ja: { summary: "", overview: "", story: "", highlights: [], editorialStatus: "draft" },
    },
    aliases: [],
    genres: ["rpg"],
    themes: ["fantasy"],
    contentType: "full-game",
    developers: [],
    publishers: [],
    releaseDate: null,
    nsfw: false,
    popularity: 5,
    editorialRating: null,
    editorialStatus: "draft",
    qualityFlags: [],
    indexPolicy: "auto",
    relations: [],
    externalLinks: [],
    instances: overrides.instances ?? [makeInstance(languages)],
    languages,
    coverUrl: null,
    indexable: { en: true, "zh-Hans": true, ja: true },
    ...overrides,
  };
};

test("language tier ordering: active UI locale > shared game language > fallback, with zh-Hans/zh-Hant separation", () => {
  const current = makeGame("current-pt", { languages: ["pt"] });
  const jaGame = makeGame("alpha-ja", { languages: ["ja"], popularity: 1 });
  const ptGame = makeGame("beta-pt", { languages: ["pt"], popularity: 10 });
  const enGame = makeGame("gamma-en", { languages: ["en"], popularity: 20 });
  const zhHantGame = makeGame("delta-hant", { languages: ["zh-Hant"], popularity: 30 });
  const zhHansGame = makeGame("epsilon-hans", { languages: ["zh-Hans"], popularity: 2 });
  const pool = [current, jaGame, ptGame, enGame, zhHantGame, zhHansGame];

  // On /ja/: jaGame (tier 2) -> ptGame (tier 1, shared with current) -> remaining by compareGames (popularity desc)
  assert.deepEqual(
    selectSimilarGames(pool, current, "ja", 4).map((g) => g.slug),
    ["alpha-ja", "beta-pt", "delta-hant", "gamma-en"],
  );

  // On /zh-Hans/: zhHansGame (tier 2) ranks first; zh-Hant must NOT be treated as zh-Hans
  assert.deepEqual(
    selectSimilarGames(pool, current, "zh-Hans", 4).map((g) => g.slug),
    ["epsilon-hans", "beta-pt", "delta-hant", "gamma-en"],
  );

  // On /en/: enGame (tier 2) -> ptGame (tier 1) -> remaining by popularity
  assert.deepEqual(
    selectSimilarGames(pool, current, "en", 4).map((g) => g.slug),
    ["gamma-en", "beta-pt", "delta-hant", "epsilon-hans"],
  );
});

test("prefers verified playable instances over unavailable or needsReview candidates", () => {
  const current = makeGame("current", { languages: ["ja"] });
  const unavailableJa = makeGame("broken-ja", {
    languages: ["ja"],
    popularity: 99,
    instances: [makeInstance(["ja"], { available: false })],
  });
  const reviewJa = makeGame("review-ja", {
    languages: ["ja"],
    popularity: 98,
    instances: [makeInstance(["ja"], { available: true, needsReview: true })],
  });
  const playableEn = makeGame("playable-en", {
    languages: ["en"],
    popularity: 1,
  });
  // Multi-instance game whose ja version is unavailable, only en version is playable
  const mixedEnOnly = makeGame("mixed-en", {
    languages: ["en", "ja"],
    popularity: 50,
    instances: [
      makeInstance(["en"], { available: true, needsReview: false }),
      makeInstance(["ja"], { available: false, needsReview: false }),
    ],
  });
  const playableJa = makeGame("playable-ja", {
    languages: ["ja"],
    popularity: 2,
  });

  const result = selectSimilarGames(
    [current, unavailableJa, reviewJa, playableEn, mixedEnOnly, playableJa],
    current,
    "ja",
    5,
  );
  assert.deepEqual(
    result.map((g) => g.slug),
    ["playable-ja", "mixed-en", "playable-en", "broken-ja", "review-ja"],
  );
});

test("normalized Jaccard tag scoring prevents tag-stuffed works from crowding out focused matches", () => {
  const current = makeGame("focused-rpg", {
    genres: ["rpg"],
    themes: ["horror"],
    languages: ["en"],
  });
  const focusedMatch = makeGame("clean-horror-rpg", {
    genres: ["rpg"],
    themes: ["horror"],
    languages: ["en"],
    popularity: 1,
  });
  const tagStuffed = makeGame("everything-bagel", {
    genres: ["rpg", "action", "adventure", "puzzle", "visual-novel"],
    themes: ["horror", "comedy", "romance", "drama", "fantasy", "mystery"],
    languages: ["en"],
    popularity: 100,
  });
  const genreOnlyFocused = makeGame("pure-rpg", {
    genres: ["rpg"],
    themes: ["sci-fi"],
    languages: ["en"],
    popularity: 5,
  });
  const themeOnlyFocused = makeGame("horror-vn", {
    genres: ["visual-novel"],
    themes: ["horror"],
    languages: ["en"],
    popularity: 5,
  });

  const result = selectSimilarGames(
    [current, tagStuffed, themeOnlyFocused, genreOnlyFocused, focusedMatch],
    current,
    "en",
    4,
  );
  // Scores: focusedMatch (3.0) > genreOnlyFocused (2.0) > themeOnlyFocused (1.0) > tagStuffed (2*1/5 + 1/6 = 0.567)
  assert.deepEqual(
    result.map((g) => g.slug),
    ["clean-horror-rpg", "pure-rpg", "horror-vn", "everything-bagel"],
  );
});

test("excludes explicit relations and caps recommendations to one entry per series cluster", () => {
  const current = makeGame("hero-quest", {
    relations: [{ slug: "hero-quest-2", type: "sequel" }],
  });
  const explicitSequel = makeGame("hero-quest-2", { popularity: 100 });
  // Implicit slug-prefix series (3 entries)
  const seriesA1 = makeGame("urrezko-kaiola-terminal-1", { popularity: 90 });
  const seriesA2 = makeGame("urrezko-kaiola-terminal-2", { popularity: 89 });
  const seriesA3 = makeGame("urrezko-kaiola-gaiden-1", { popularity: 88 });
  // Relation-linked series with completely different slugs
  const relSeries1 = makeGame("bloodmoney", {
    popularity: 80,
    relations: [{ slug: "human-expenditure-program", type: "sequel" }],
  });
  const relSeries2 = makeGame("human-expenditure-program", {
    popularity: 79,
    relations: [{ slug: "bloodmoney", type: "prequel" }],
  });
  const standalone1 = makeGame("moonlight-tale", { popularity: 10 });
  const standalone2 = makeGame("starlight-voyage", { popularity: 9 });

  const pool = [
    current,
    explicitSequel,
    seriesA1,
    seriesA2,
    seriesA3,
    relSeries1,
    relSeries2,
    standalone1,
    standalone2,
  ];
  const result = selectSimilarGames(pool, current, "en", 4);
  assert.deepEqual(
    result.map((g) => g.slug),
    ["urrezko-kaiola-terminal-1", "bloodmoney", "moonlight-tale", "starlight-voyage"],
  );
  assert(!result.some((g) => g.slug === "hero-quest-2"), "Explicit relation must be excluded");

  // Backfill behavior when fewer than limit distinct series clusters exist
  const smallPool = [current, seriesA1, seriesA2, seriesA3];
  assert.deepEqual(
    selectSimilarGames(smallPool, current, "en", 3).map((g) => g.slug),
    ["urrezko-kaiola-terminal-1", "urrezko-kaiola-terminal-2", "urrezko-kaiola-gaiden-1"],
  );
});

test("enforces strict nsfw isolation, non-self, shared-tag requirement, and deterministic tie-breaking", () => {
  const safe = makeGame("safe-game", { nsfw: false });
  const adult = makeGame("adult-game", { nsfw: true, popularity: 100 });
  const unknown = makeGame("unknown-game", { nsfw: "unknown", popularity: 100 });
  const unrelatedTag = makeGame("no-shared-tag", {
    genres: ["puzzle"],
    themes: ["comedy"],
    popularity: 100,
  });
  const tieB = makeGame("zeta-game", {
    popularity: 5,
    titleByLocale: { en: "Beta Title", "zh-Hans": "B", ja: "B" },
  });
  const tieA = makeGame("alpha-game", {
    popularity: 5,
    titleByLocale: { en: "Alpha Title", "zh-Hans": "A", ja: "A" },
  });

  const pool = [safe, adult, unknown, unrelatedTag, tieB, tieA];
  assert.deepEqual(
    selectSimilarGames(pool, safe, "en", 4).map((g) => g.slug),
    ["alpha-game", "zeta-game"],
  );
  assert.deepEqual(selectSimilarGames(pool, unknown, "en", 4), []);
  assert.deepEqual(selectSimilarGames(pool, adult, "en", 4), []);
});

test("localized similarExplanation copy mentions playable language matching in all UI locales", () => {
  assert.match(UI.en.similarExplanation, /playable language/i);
  assert.match(UI["zh-Hans"].similarExplanation, /实际游戏语言/);
  assert.match(UI.ja.similarExplanation, /プレイ可能な言語/);
});

test("real snapshot audit: improves locale language match and eliminates multi-slot series repetition", () => {
  const games = snapshot.games;
  const clusters = buildSeriesClusters(games);

  for (const locale of LOCALES) {
    let totalSlots = 0;
    let localeMatched = 0;
    let relationOverlaps = 0;
    let seriesRepeatPages = 0;

    for (const game of games) {
      const recs = selectSimilarGames(games, game, locale, 4, clusters);
      const relationSlugs = new Set(game.relations.map((r) => r.slug));
      const seenClusters = new Set();
      let repeatedSeries = false;

      for (const rec of recs) {
        totalSlots++;
        assert.notEqual(rec.slug, game.slug);
        assert.equal(rec.nsfw, game.nsfw);
        assert(
          [...game.genres, ...game.themes].some(
            (tag) => rec.genres.includes(tag) || rec.themes.includes(tag),
          ),
        );
        if (relationSlugs.has(rec.slug)) relationOverlaps++;
        if (rec.languages.includes(locale) && hasPlayableInstance(rec)) localeMatched++;
        const cluster = clusters.get(rec.slug);
        if (seenClusters.has(cluster)) repeatedSeries = true;
        seenClusters.add(cluster);
      }
      if (repeatedSeries) seriesRepeatPages++;
    }

    assert.equal(relationOverlaps, 0, locale + ": explicit relations must not duplicate in similarGames");
    assert.equal(seriesRepeatPages, 0, locale + ": zero detail pages should repeat a series cluster");
    const matchRate = localeMatched / totalSlots;
    // Baseline locale match rates were 50.6% (en), 33.8% (zh-Hans), 5.4% (ja).
    assert(matchRate > 0.9, locale + ": expected >90% playable UI-locale match rate, got " + (matchRate * 100).toFixed(1) + "%");
  }
});
