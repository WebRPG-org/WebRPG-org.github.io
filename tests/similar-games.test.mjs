import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildSeriesClusters,
  hasPlayableInstance,
  hasPlayableInstanceInLocale,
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

test("counterexample: playable English + disabled or needsReview Japanese does not count as Japanese-playable", () => {
  const current = makeGame("current-ja", { languages: ["ja"] });
  const disabledJaWithPlayableEn = makeGame("playable-en-disabled-ja", {
    languages: ["en", "ja"],
    popularity: 100,
    instances: [
      makeInstance(["en"], { id: "inst-en", available: true, needsReview: false }),
      makeInstance(["ja"], { id: "inst-ja-off", available: false, needsReview: false }),
    ],
  });
  const reviewJaWithPlayableEn = makeGame("playable-en-review-ja", {
    languages: ["en", "ja"],
    popularity: 95,
    instances: [
      makeInstance(["en"], { id: "inst-en-2", available: true, needsReview: false }),
      makeInstance(["ja"], { id: "inst-ja-rev", available: true, needsReview: true }),
    ],
  });
  const truePlayableJa = makeGame("true-playable-ja", {
    languages: ["ja"],
    popularity: 1,
    instances: [makeInstance(["ja"], { id: "inst-ja-ok", available: true, needsReview: false })],
  });

  // Naive check (rec.languages.includes("ja") && hasPlayableInstance(rec)) would falsely pass on both counterexamples.
  for (const counterexample of [disabledJaWithPlayableEn, reviewJaWithPlayableEn]) {
    assert.equal(counterexample.languages.includes("ja"), true);
    assert.equal(hasPlayableInstance(counterexample), true);
    assert.equal(hasPlayableInstanceInLocale(counterexample, "ja"), false);
    assert.equal(hasPlayableInstanceInLocale(counterexample, "en"), true);
  }
  assert.equal(hasPlayableInstanceInLocale(truePlayableJa, "ja"), true);

  const recs = selectSimilarGames(
    [current, disabledJaWithPlayableEn, reviewJaWithPlayableEn, truePlayableJa],
    current,
    "ja",
    3,
  );
  assert.deepEqual(
    recs.map((g) => g.slug),
    ["true-playable-ja", "playable-en-disabled-ja", "playable-en-review-ja"],
  );
  assert.equal(recs.filter((rec) => hasPlayableInstanceInLocale(rec, "ja")).length, 1);
});

const sharesAnyTag = (a, b) =>
  [...a.genres, ...a.themes].some((tag) => b.genres.includes(tag) || b.themes.includes(tag));

/**
 * Verifies universal recommendation invariants that must hold on ANY valid catalog
 * (pinned, live, mutated, or sparse), measuring language and playability on the
 * same verified available instance via hasPlayableInstanceInLocale.
 */
function verifyCatalogInvariants(games, limit = 4) {
  const clusters = buildSeriesClusters(games);
  const report = {};

  for (const locale of LOCALES) {
    let totalSlots = 0;
    let sameInstanceLocaleMatched = 0;
    let achievableLocaleMatched = 0;
    let playableMatched = 0;
    let achievablePlayableMatched = 0;
    let relationOverlaps = 0;
    let seriesRepeatPages = 0;

    for (const game of games) {
      const recs = selectSimilarGames(games, game, locale, limit, clusters);
      const recsAgain = selectSimilarGames(games, game, locale, limit, clusters);
      assert.deepEqual(
        recs.map((r) => r.slug),
        recsAgain.map((r) => r.slug),
        `${locale}/${game.slug}: recommendations must be deterministic`,
      );

      const relationSlugs = new Set(game.relations.map((r) => r.slug));
      const excludedSlugs = new Set([game.slug, ...relationSlugs]);
      const eligible =
        game.genres.length === 0 && game.themes.length === 0
          ? []
          : games.filter(
              (other) =>
                !excludedSlugs.has(other.slug) &&
                other.nsfw === game.nsfw &&
                sharesAnyTag(game, other),
            );

      assert.equal(
        recs.length,
        Math.min(limit, eligible.length),
        `${locale}/${game.slug}: expected min(limit, eligible.length) recommendations`,
      );
      assert.equal(
        new Set(recs.map((r) => r.slug)).size,
        recs.length,
        `${locale}/${game.slug}: duplicate recommendation slugs`,
      );

      const seenClusters = new Set();
      let pagePlayable = 0;
      let pageSameInstanceLocale = 0;
      let repeatedSeries = false;

      for (const rec of recs) {
        totalSlots++;
        assert.notEqual(rec.slug, game.slug);
        assert.equal(rec.nsfw, game.nsfw);
        assert(sharesAnyTag(game, rec), `${locale}/${game.slug}: must share at least one tag with ${rec.slug}`);
        if (relationSlugs.has(rec.slug)) relationOverlaps++;
        if (hasPlayableInstance(rec)) pagePlayable++;
        if (hasPlayableInstanceInLocale(rec, locale)) pageSameInstanceLocale++;
        const cluster = clusters.get(rec.slug) ?? rec.slug;
        if (seenClusters.has(cluster)) repeatedSeries = true;
        seenClusters.add(cluster);
      }

      if (repeatedSeries) seriesRepeatPages++;

      const distinctEligibleClusters = new Set(
        eligible.map((other) => clusters.get(other.slug) ?? other.slug),
      ).size;
      assert.equal(
        seenClusters.size,
        Math.min(recs.length, distinctEligibleClusters),
        `${locale}/${game.slug}: series cluster repetition is only allowed when fewer than limit distinct clusters exist`,
      );

      const distinctPlayableClusters = new Set(
        eligible.filter(hasPlayableInstance).map((other) => clusters.get(other.slug) ?? other.slug),
      ).size;
      const minExpectedPlayable = Math.min(recs.length, distinctPlayableClusters);
      assert(
        pagePlayable >= minExpectedPlayable,
        `${locale}/${game.slug}: expected >=${minExpectedPlayable} verified playable recs, got ${pagePlayable}`,
      );

      const distinctPlayableLocaleClusters = new Set(
        eligible
          .filter((other) => hasPlayableInstanceInLocale(other, locale))
          .map((other) => clusters.get(other.slug) ?? other.slug),
      ).size;
      const minExpectedLocale = Math.min(recs.length, distinctPlayableLocaleClusters);
      assert(
        pageSameInstanceLocale >= minExpectedLocale,
        `${locale}/${game.slug}: expected >=${minExpectedLocale} same-instance ${locale}-playable recs, got ${pageSameInstanceLocale}`,
      );

      playableMatched += pagePlayable;
      achievablePlayableMatched += minExpectedPlayable;
      sameInstanceLocaleMatched += pageSameInstanceLocale;
      achievableLocaleMatched += minExpectedLocale;
    }

    assert.equal(relationOverlaps, 0, `${locale}: explicit relations must not duplicate in similarGames`);
    report[locale] = {
      totalSlots,
      sameInstanceLocaleMatched,
      achievableLocaleMatched,
      playableMatched,
      achievablePlayableMatched,
      relationOverlaps,
      seriesRepeatPages,
    };
  }

  return report;
}

test("fixed-catalog quality baseline: achieves >90% same-instance playable locale match and zero series repetition", () => {
  // Deterministic fixed catalog independent of live WebRPG-org/index drift:
  // 5 distinct standalone games per UI locale + a 3-entry slug-prefix series + an explicit relation pair
  // + a mixed-instance counterexample (playable en, disabled ja) + an unavailable game + an adult cluster.
  const enSlugs = ["amber-blade", "cobalt-tower", "garnet-harbor", "ivory-garden", "jasper-citadel"];
  const zhSlugs = ["lotus-pavilion", "jade-courtyard", "plum-lantern", "bamboo-valley", "orchid-bridge"];
  const jaSlugs = ["sakura-shrine", "momiji-village", "tsubaki-estate", "hotaru-forest", "kagura-island"];
  const fixedCatalog = [
    ...enSlugs.map((slug, i) => makeGame(slug, { languages: ["en"], popularity: 10 - i })),
    ...zhSlugs.map((slug, i) => makeGame(slug, { languages: ["zh-Hans"], popularity: 10 - i })),
    ...jaSlugs.map((slug, i) => makeGame(slug, { languages: ["ja"], popularity: 10 - i })),
    makeGame("chronicle-saga-1", { languages: ["en", "zh-Hans", "ja"], popularity: 50 }),
    makeGame("chronicle-saga-2", { languages: ["en", "zh-Hans", "ja"], popularity: 49 }),
    makeGame("chronicle-saga-3", { languages: ["en", "zh-Hans", "ja"], popularity: 48 }),
    makeGame("linked-origin", {
      languages: ["en", "zh-Hans", "ja"],
      popularity: 40,
      relations: [{ slug: "linked-aftermath", type: "sequel" }],
    }),
    makeGame("linked-aftermath", {
      languages: ["en", "zh-Hans", "ja"],
      popularity: 39,
      relations: [{ slug: "linked-origin", type: "prequel" }],
    }),
    makeGame("mixed-en-disabled-ja", {
      languages: ["en", "ja"],
      popularity: 99,
      instances: [
        makeInstance(["en"], { id: "fixed-en-ok", available: true, needsReview: false }),
        makeInstance(["ja"], { id: "fixed-ja-off", available: false, needsReview: false }),
      ],
    }),
    makeGame("unplayable-ja", {
      languages: ["ja"],
      popularity: 98,
      instances: [makeInstance(["ja"], { id: "fixed-ja-unavail", available: false })],
    }),
    makeGame("unscored-safe", {
      languages: ["en", "zh-Hans", "ja"],
      popularity: null,
    }),
  ];

  const report = verifyCatalogInvariants(fixedCatalog, 4);
  for (const locale of LOCALES) {
    const metrics = report[locale];
    assert.equal(metrics.seriesRepeatPages, 0, `${locale}: fixed catalog has >=5 distinct clusters so series repetition must be 0`);
    const matchRate = metrics.sameInstanceLocaleMatched / metrics.totalSlots;
    assert(
      matchRate > 0.9,
      `${locale}: expected >90% same-instance playable UI-locale match rate on fixed catalog, got ${(matchRate * 100).toFixed(1)}%`,
    );
    assert.equal(
      metrics.sameInstanceLocaleMatched,
      metrics.achievableLocaleMatched,
      `${locale}: fixed catalog should fill all achievable same-instance locale-playable slots`,
    );
  }
});

test("mutated and sparse catalogs: preserves invariants with series backfill, low locale coverage, and null popularity", () => {
  // Sparse catalog where series backfill is unavoidable and Japanese playable coverage is intentionally <50%.
  const sparseCatalog = [
    makeGame("solo-anchor", { languages: ["ja"], popularity: null }),
    makeGame("only-series-part-1", { languages: ["en"], popularity: 20 }),
    makeGame("only-series-part-2", { languages: ["en"], popularity: 19 }),
    makeGame("only-series-part-3", {
      languages: ["en", "ja"],
      popularity: 18,
      instances: [
        makeInstance(["en"], { id: "sp-en", available: true, needsReview: false }),
        makeInstance(["ja"], { id: "sp-ja-disabled", available: false, needsReview: false }),
      ],
    }),
    makeGame("rare-ja-work", { languages: ["ja"], popularity: 1 }),
    makeGame("isolated-unknown", { nsfw: "unknown", genres: ["puzzle"], themes: ["mystery"], languages: ["ja"] }),
  ];

  const sparseReport = verifyCatalogInvariants(sparseCatalog, 4);
  assert(sparseReport.ja.seriesRepeatPages > 0, "Sparse catalog should exercise series backfill when alternatives are absent");
  assert(
    sparseReport.ja.sameInstanceLocaleMatched / sparseReport.ja.totalSlots < 0.9,
    "Sparse catalog should remain valid even when same-instance ja coverage is below 90%",
  );

  // Mutated snapshot subset: drop popular anchors, disable ja on a third of remaining games,
  // null out popularity, and retain in-subset relations.
  const baseSubset = snapshot.games
    .filter((g) => !["narcissu", "fairy-maze", "cold-front", "ambrosia"].includes(g.slug))
    .slice(0, 60);
  const subsetSlugs = new Set(baseSubset.map((g) => g.slug));
  const mutatedSubset = baseSubset.map((game, index) => {
    const relations = game.relations.filter((rel) => subsetSlugs.has(rel.slug));
    if (index % 3 === 0) {
      return {
        ...game,
        popularity: null,
        relations,
        instances: game.instances.map((inst) =>
          inst.languages.includes("ja") ? { ...inst, available: false } : inst,
        ),
      };
    }
    return { ...game, relations };
  });

  const mutatedReport = verifyCatalogInvariants(mutatedSubset, 4);
  for (const locale of LOCALES) {
    assert(mutatedReport[locale].totalSlots > 0, `${locale}: mutated snapshot subset should produce recommendations`);
  }
});

test("live-catalog invariants: deterministic, strict NSFW, zero relation overlap, and optimal same-instance locale/series behavior", () => {
  const report = verifyCatalogInvariants(snapshot.games, 4);
  for (const locale of LOCALES) {
    const metrics = report[locale];
    assert(metrics.totalSlots > 0, `${locale}: live catalog should produce recommendation slots`);
    assert(
      metrics.sameInstanceLocaleMatched >= metrics.achievableLocaleMatched,
      `${locale}: live catalog should fill every achievable same-instance playable locale slot`,
    );
    assert(
      metrics.playableMatched >= metrics.achievablePlayableMatched,
      `${locale}: live catalog should fill every achievable verified playable slot`,
    );
  }
});
