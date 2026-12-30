import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  normalizeCatalog, canIndexGameLocale, registerAdapter, adaptGameV1,
  makeSearchIndex, searchGames, sortedGames, LOCALES, PAGE_SIZE,
} from "../scripts/catalog-core.mjs";
import { TAXONOMY, taxonomyLabel, taxonomySearchTerms } from "../src/i18n/taxonomy.ts";
import { normalizeSearchText, tokenizeSearchQuery } from "../src/lib/search.ts";
const snapshot = JSON.parse(readFileSync(new URL("../.cache/catalog.json", import.meta.url), "utf8"));
const rawGames = JSON.parse(readFileSync(new URL("../.cache/snapshots/" + snapshot.source.commit + "/games.json", import.meta.url), "utf8"));
const rawList = JSON.parse(readFileSync(new URL("../.cache/snapshots/" + snapshot.source.commit + "/list.json", import.meta.url), "utf8"));
const fixtureGame = (slug, instances, extra={}) => ({
  schemaVersion: 1, slug, originalTitle: "Fixture " + slug,
  introductions: {en:{summary:"A factual introduction for a playable browser game.",editorialStatus:"draft"}},
  editorial: {status:"draft",qualityFlags:["description-unverified"]},
  contentAdvisory: {nsfw:false}, seo:{indexPolicy:"auto"},
  taxonomy:{genres:["rpg"],themes:["fantasy"]}, instances, ...extra,
});
const inner = {type:"internal",id:"one",title:"Playable",languages:["pt","zh-Hant"]};
const listEntry = {id:"one",status:"verified",forkName:"Creator-One",pagesUrl:"https://webrpg.org/Creator-One/alt-entry.html",
  meta:{gameSlug:"fixture",playable:true},sourceHeadSha:"sha"};
const fixture = () => ({registryVersion:1,games:{fixture:fixtureGame("fixture",[{...inner}])}});
const normalize = (registry=fixture(), list=[listEntry]) => normalizeCatalog(registry,list);
const digest = (games) => createHash("sha256").update(JSON.stringify(games)).digest("hex");

test("real immutable snapshot: all works and draft game locales remain indexable when technically valid", () => {
  const normalized = normalizeCatalog(rawGames,rawList,snapshot.source);
  assert.equal(normalized.stats.games,snapshot.games.length);
  assert.equal(normalized.stats.instances,snapshot.stats.instances);
  assert.equal(normalized.stats.unknownNsfw,normalized.games.filter(g=>g.nsfw==="unknown").length);
  assert(normalized.stats.unknownNsfw>0);
  assert(normalized.stats.multiInstanceGames>=1);
  assert(normalized.stats.indexableGameLocales > 1200);
  assert.equal(normalized.stats.indexableGameLocales,snapshot.stats.indexableGameLocales);
  assert(normalized.games.some(g=>g.editorialStatus==="draft" && g.indexable.en === true));
  assert(normalized.games.some(g=>g.nsfw === "unknown" && g.indexable.en === true));
  assert(normalized.games.some(g=>g.nsfw === true && g.indexable.en === true));
  assert(makeSearchIndex(normalized.games,"en").every(row => !["popularity","rating","assessmentNote","editorialRating"].some(key => Object.hasOwn(row,key))));
});

test("per-game schema adapter accepts known revisions, rejects unknown revisions", () => {
  const x=fixture();x.games.fixture.schemaVersion=2;
  assert.throws(()=>normalize(x),/No Game adapter/);
  registerAdapter(2,(key,src)=>({...adaptGameV1(key,{...src,schemaVersion:1}),schemaVersion:2}));
  assert.equal(normalize(x).games[0].schemaVersion,2);
});

test("bidirectional linkage, playable state, ID ownership and path reservation fail closed", () => {
  const x=fixture();
  assert.throws(()=>normalize(x,[]),/missing list ID/);
  assert.throws(()=>normalize(x,[{...listEntry,meta:{gameSlug:"other",playable:true}}]),/mismatch/);
  assert.throws(()=>normalize(x,[{...listEntry,meta:{gameSlug:"fixture",playable:false}}]),/Non-playable/);
  assert.throws(()=>normalize({registryVersion:1,games:{fixture:x.games.fixture,other:fixtureGame("other",[inner])}}),/Duplicate internal/);
  assert.throws(()=>normalize({registryVersion:1,games:{"../bad":fixtureGame("../bad",[inner])}}),/slug/);
  assert.throws(()=>normalize(x,[{...listEntry,forkName:"assets"}]),/collides/);
});

test("linked instance lifecycle preserves the work and suppresses stale runtime links", () => {
  for (const status of ["indexed", "check_error", "unavailable", "retry_exhausted", "invalid_structure", "skipped_large", "duplicate_name"]) {
    for (const pagesUrl of [undefined, listEntry.pagesUrl]) {
      const catalog=normalize(fixture(),[{...listEntry,status,pagesUrl,cover:"https://webrpg.org/old.png"}]);
      const game=catalog.games[0], instance=game.instances[0];
      assert.equal(instance.available,false,status);
      assert.equal(instance.playUrl,"");
      assert.equal(instance.coverUrl,null);
      assert.equal(game.indexable.en,false);
      assert(catalog.warnings.some(w=>w.code==="instance-unavailable"));
    }
  }
  const hidden=normalize(fixture(),[{...listEntry,status:"hidden"}]).games[0];
  assert.equal(hidden.instances.length,0);
  assert.equal(hidden.indexable.en,false);
  assert.equal(normalize().games[0].indexable.en,true);
  assert.throws(()=>normalize(fixture(),[{...listEntry,status:"typo"}]),/Unknown linked instance status/);
  assert.throws(()=>normalize(fixture(),[{...listEntry,pagesUrl:undefined}]),/Invalid original runtime URL/);
  const mixed=fixture();
  mixed.games.fixture.instances.push({type:"external",title:"Other",url:"https://example.org/game",available:true,languages:["en"]});
  assert.equal(normalize(mixed,[{...listEntry,status:"unavailable"}]).games[0].indexable.en,true);
});

test("explicit boolean NSFW differences between games and list must stop the build", () => {
  const x=fixture();
  x.games.fixture.instances[0].nsfw=true;
  assert.throws(()=>normalize(x,[{...listEntry,meta:{...listEntry.meta,nsfw:false}}]),/NSFW classification mismatch/);
  x.games.fixture.instances[0].nsfw=false;
  assert.throws(()=>normalize(x,[{...listEntry,meta:{...listEntry.meta,nsfw:true}}]),/NSFW classification mismatch/);
});

test("unknown and absent NSFW remain tri-state; nested original URLs and playable languages are preserved", () => {
  const x=fixture();x.games.fixture.contentAdvisory={nsfw:"unknown"};
  const view=normalize(x).games[0];
  assert.equal(view.nsfw,"unknown"); assert.equal(view.instances[0].nsfw,"unknown");
  assert.equal(view.instances[0].playUrl,listEntry.pagesUrl);
  assert.deepEqual(view.instances[0].languages,["pt","zh-Hant"]);
  assert.equal(view.indexable.en,true);
  const fallback=normalize(x,[{...listEntry,meta:{...listEntry.meta,nsfw:true}}]).games[0];
  assert.equal(fallback.instances[0].nsfw,true);
});

test("known, available external URLs need no second editorial stage", () => {
  const x={registryVersion:1,games:{external:fixtureGame("external",[{type:"external",title:"Play elsewhere",url:"https://example.org/run/index.html",cover:"https://example.org/cover.png",languages:["ko"],available:true,nsfw:false}])}};
  const view=normalize(x,[]).games[0];
  assert.equal(view.instances[0].playUrl,"https://example.org/run/index.html");
  assert.equal(view.instances[0].coverUrl,"https://example.org/cover.png");
  assert.equal(view.instances[0].available,true);
  assert.equal(view.indexable.ja,true);
  assert(view.languages.includes("ko"));
  assert.equal(view.instances[0].type,"external");
  x.games.external.instances[0].available=false;
  assert.equal(normalize(x,[]).games[0].indexable.en,false);
});

test("changed internal source provenance invalidates a previously pinned source version", () => {
  const x=fixture();
  const altered={...listEntry,meta:{...listEntry.meta,reviewedSourceHeadSha:"older-revision"},sourceHeadSha:"newer-revision"};
  const view=normalize(x,[altered]).games[0];
  assert.equal(view.instances[0].needsReview,true);
  assert.equal(view.indexable.en,false);
});

test("draft, empty, short and placeholder intros never affect page indexability", () => {
  const x=fixture();x.games.fixture.introductions={};
  const g=normalize(x).games[0];
  for(const locale of LOCALES)assert.equal(g.indexable[locale],true);
  const variants=["", "Hi", "待审核的作品介绍（示例内容，不应发布）", "lorem ipsum placeholder"];
  for(const summary of variants) {
    const entry=fixture();entry.games.fixture.introductions.en={summary,editorialStatus:"draft"};
    entry.games.fixture.contentAdvisory={nsfw:"unknown"};
    const game=normalize(entry).games[0];
    assert.equal(canIndexGameLocale(game,"en"),true,summary);
  }
  const blocked=fixture();blocked.games.fixture.seo={indexPolicy:"noindex"};
  assert(LOCALES.every(l=>normalize(blocked).games[0].indexable[l]===false));
  assert.equal(normalize(fixture(),[{...listEntry,reachable:false}]).games[0].indexable.en,false);
});

test("relations use gameId, keep directed type, reject broken references, and retain real snapshot associations", () => {
  const two={registryVersion:1,games:{
    fixture:{...fixtureGame("fixture",[inner]),relations:[{gameId:"followup",type:"sequel"}]},
    followup:{...fixtureGame("followup",[{type:"external",title:"Other",url:"https://example.com/game",languages:["ja"],available:true}]),relations:[{gameId:"fixture",type:"prequel"}]},
  }};
  const catalog=normalize(two);
  assert.deepEqual(catalog.games.find(g=>g.slug==="fixture").relations,[{slug:"followup",type:"sequel"}]);
  assert.deepEqual(catalog.games.find(g=>g.slug==="followup").relations,[{slug:"fixture",type:"prequel"}]);
  two.games.fixture.relations[0].gameId="nonexistent";
  assert.throws(()=>normalize(two),/Invalid relation target/);
  const real=normalizeCatalog(rawGames,rawList,snapshot.source);
  const slugSet=new Set(real.games.map(g=>g.slug));
  const withRelations=real.games.filter(g=>g.relations.length>0);
  assert(withRelations.length>0);
  for(const game of withRelations){
    const rawRelations=Array.isArray(rawGames.games[game.slug]?.relations)?rawGames.games[game.slug].relations:[];
    assert.equal(game.relations.length,rawRelations.length,game.slug);
    for(const relation of game.relations){
      assert(slugSet.has(relation.slug),game.slug+" -> "+relation.slug);
      assert.notEqual(relation.slug,game.slug);
      assert(relation.type.length>0,game.slug);
    }
  }
});

test("source credits retain validated URLs, without inventing author identities", () => {
  const input=fixture();
  input.games.fixture.developers=[{name:"Creator",url:"https://github.com/creator"}, {name:"Bad",url:"javascript:alert(1)"}];
  input.games.fixture.publishers=[{name:"Publisher",url:"https://example.com/credits"}];
  const result=normalize(input).games[0];
  assert.deepEqual(result.developers,[{name:"Creator",url:"https://github.com/creator"},{name:"Bad",url:null}]);
  assert.deepEqual(result.publishers,[{name:"Publisher",url:"https://example.com/credits"}]);
  const real=normalizeCatalog(rawGames,rawList,snapshot.source);
  assert(real.games.some(g=>g.developers.some(x=>x.url)));
});

test("deterministic digest includes relationships, credits, links and release date", () => {
  const game=normalize().games[0];
  const old=digest([game]);
  assert.equal(typeof old,"string");
  assert.notEqual(digest([{...game,relations:[{slug:"else",type:"sequel"}]}]),old);
  assert.notEqual(digest([{...game,developers:[{name:"Changed",url:"https://example.org"}]}]),old);
  assert.notEqual(digest([{...game,releaseDate:"2026-01-01"}]),old);
  assert.notEqual(digest([{...game,externalLinks:[{url:"https://example.org",label:"Official",type:"home"}]}]),old);
});

test("search index covers all Game records, beyond the first 36, without popularity", () => {
  const sampleLanguage=snapshot.games.flatMap(g=>g.languages).find(lang=>!LOCALES.includes(lang))
    || snapshot.games.find(g=>g.languages.length>0)?.languages[0];
  assert(sampleLanguage,"Snapshot should expose at least one playable language");
  for(const locale of LOCALES){
    const index=makeSearchIndex(snapshot.games,locale);
    assert.equal(index.length,snapshot.stats.games);
    assert(index.length>PAGE_SIZE);
    const beyond=index.at(-1);
    assert(searchGames(index,beyond.slug,{nsfw:true}).some(x=>x.slug===beyond.slug));
    assert(index.some(x=>x.languages.includes(sampleLanguage)));
    assert(searchGames(index,"",{language:sampleLanguage,nsfw:true}).length>0);
    assert(!index.some(x=>Object.hasOwn(x,"popularity") || Object.hasOwn(x,"rating")));
  }
});


test("catalog sorts by source popularity, then a fixed English title in all locales; ratings remain display-only", () => {
  const real=normalizeCatalog(rawGames,rawList,snapshot.source);
  const collator=new Intl.Collator("en",{sensitivity:"base",numeric:true});
  assert(real.games.every(g=>g.popularity===null||(Number.isSafeInteger(g.popularity)&&g.popularity>=0)));
  assert(real.games.every(g=>g.editorialRating===null||(typeof g.editorialRating==="number"&&Number.isFinite(g.editorialRating)&&g.editorialRating>=0&&g.editorialRating<=10)));
  for (const locale of LOCALES) {
    const sorted=sortedGames(real.games,locale);
    assert.equal(sorted.length,real.games.length);
    for (let i=1;i<sorted.length;i++) {
      const prev=sorted[i-1], curr=sorted[i];
      const prevPop=prev.popularity??-1, currPop=curr.popularity??-1;
      assert(prevPop>=currPop);
      if (prevPop===currPop) {
        const titleCmp=collator.compare(prev.titleByLocale.en,curr.titleByLocale.en);
        assert(titleCmp<0||(titleCmp===0&&prev.slug.localeCompare(curr.slug,"en")<=0),prev.slug+" vs "+curr.slug);
      }
    }
    assert.deepEqual(sorted.map(g=>g.slug),sortedGames(real.games,"en").map(g=>g.slug),"Language switch must not change the full catalog rank");
    const index=makeSearchIndex(real.games,locale);
    assert.deepEqual(index.map(g=>g.slug),makeSearchIndex(real.games,"en").map(g=>g.slug),"Search browse results should use the same English ordering");
    assert(index.every(g=>!Object.hasOwn(g,"popularity")&&!Object.hasOwn(g,"editorialRating")&&!Object.hasOwn(g,"aggregateRating")));
  }
  const fixtureRegistry={registryVersion:1,games:{
    "alpha-popular":{...fixtureGame("alpha-popular",[{type:"external",title:"Play",url:"https://example.org/a",languages:["en"],available:true}]),popularity:9},
    "beta-rated":{...fixtureGame("beta-rated",[{type:"external",title:"Play",url:"https://example.org/b",languages:["en"],available:true}]),rating:10,popularity:1},
    "gamma-unranked":{...fixtureGame("gamma-unranked",[{type:"external",title:"Play",url:"https://example.org/c",languages:["en"],available:true}]),rating:10},
  }};
  const normalized=normalize(fixtureRegistry,[]).games;
  assert.deepEqual(sortedGames(normalized,"en").map(g=>g.slug),["alpha-popular","beta-rated","gamma-unranked"]);
});

test("ratings must stay optional and reject invalid or out-of-range sources",()=>{
  const x=fixture();
  x.games.fixture.rating=9;
  assert.equal(normalize(x).games[0].editorialRating,9);
  x.games.fixture.rating=100;
  assert.equal(normalize(x).games[0].editorialRating,null);
  x.games.fixture.rating="9";
  assert.equal(normalize(x).games[0].editorialRating,null);
});


test("optional popularity is strictly numeric and deterministic, without fabricating a default",()=>{
  const x=fixture();
  x.games.fixture.popularity=7;
  assert.equal(normalize(x).games[0].popularity,7);
  x.games.fixture.popularity="7";
  assert.equal(normalize(x).games[0].popularity,null);
  x.games.fixture.popularity=-1;
  assert.equal(normalize(x).games[0].popularity,null);
  delete x.games.fixture.popularity;
  assert.equal(normalize(x).games[0].popularity,null);
  const unscored=normalize(x).games[0];
  const withZero={...unscored,slug:"zero-rank",popularity:0};
  const withRank={...unscored,slug:"ranked",popularity:1};
  assert.deepEqual(sortedGames([unscored,withZero,withRank],"en").map(g=>g.slug),["ranked","zero-rank","fixture"]);
});

test("regression: external HTTPS cover URL with popularity: null passes catalog normalization", () => {
  const externalCover="https://cdn.example.org/covers/external-game.webp";
  const registry={registryVersion:1,games:{
    "external-unranked":fixtureGame("external-unranked",[{
      type:"external",title:"External Play",url:"https://play.example.org/game/",
      cover:externalCover,languages:["en"],available:true,nsfw:false,
    }],{popularity:null}),
  }};
  const normalized=normalize(registry,[]);
  const game=normalized.games[0];
  assert.equal(game.popularity,null);
  assert.equal(game.coverUrl,externalCover);
  assert.equal(game.instances[0].coverUrl,externalCover);
  assert.equal(game.indexable.en,true);
});

test("shared taxonomy covers known genres and themes strictly and falls back consistently for unknown live tags", () => {
  assert(Object.keys(TAXONOMY).length > 0, "Shared TAXONOMY table must not be empty");
  for (const [slug, labels] of Object.entries(TAXONOMY)) {
    for (const locale of LOCALES) {
      const label = taxonomyLabel(slug, locale);
      assert(typeof label === "string" && label.trim().length > 0, `Empty label for ${slug} (${locale})`);
      assert.equal(label, labels[locale], `Label mismatch for ${slug} (${locale})`);
    }
  }
  const real = normalizeCatalog(rawGames, rawList, snapshot.source);
  const allSlugs = [...new Set(real.games.flatMap((g) => [...g.genres, ...g.themes]))].sort();
  for (const slug of allSlugs) {
    const isKnown = Object.hasOwn(TAXONOMY, slug);
    for (const locale of LOCALES) {
      const label = taxonomyLabel(slug, locale);
      assert(typeof label === "string" && label.trim().length > 0, `Empty label for ${slug} (${locale})`);
      const expected = isKnown ? TAXONOMY[slug][locale] : slug.replace(/-/g, " ");
      assert.equal(label, expected, `Label mismatch for ${slug} (${locale})`);
    }
    const terms = taxonomySearchTerms(slug);
    assert(terms.includes(slug), `taxonomySearchTerms missing raw slug for ${slug}`);
    assert(terms.includes(slug.replace(/-/g, " ")), `taxonomySearchTerms missing spaced fallback for ${slug}`);
  }
});

test("search supports CJK tags, multi-word queries, hyphen/punctuation normalization, and Latin diacritic folding", () => {
  assert.deepEqual(tokenizeSearchQuery("恐怖　RPG"), ["恐怖", "rpg"]);
  assert.deepEqual(tokenizeSearchQuery("ＲＰＧ　sci-fi: slice-of-life"), ["rpg", "sci", "fi", "slice", "of", "life"]);
  assert.equal(normalizeSearchText("1889: O Último Império"), "1889 o ultimo imperio");
  assert.equal(normalizeSearchText("Das Land mit den Löchern"), "das land mit den lochern");
  assert.equal(normalizeSearchText("ビジュアルノベル"), "ビジュアルノベル");
  assert.notEqual(normalizeSearchText("ビジュアルノベル"), normalizeSearchText("ヒシュアルノヘル"));

  // Stable synthetic fixture for strict normalization, CJK tag expansion, multi-word AND, and diacritic folding.
  const syntheticGames = [
    {
      ...fixtureGame("vn-horror", [{ ...inner, id: "s-0", languages: ["ja", "zh-Hans"] }]),
      originalTitle: "Midnight Station",
      popularity: 7,
      taxonomy: { genres: ["visual-novel"], themes: ["horror"] },
    },
    {
      ...fixtureGame("rpg-horror", [{ ...inner, id: "s-1", languages: ["en", "zh-Hans"] }]),
      originalTitle: "Dark Dungeon",
      popularity: 8,
      developers: [{ name: "Studio Nocturne", url: null }],
      taxonomy: { genres: ["rpg"], themes: ["horror"] },
    },
    {
      ...fixtureGame("fantasy-adv", [{ ...inner, id: "s-2", languages: ["en"] }]),
      originalTitle: "Skyward Quest",
      popularity: 6,
      taxonomy: { genres: ["adventure"], themes: ["fantasy", "slice-of-life"] },
    },
    {
      ...fixtureGame("scifi-rpg", [{ ...inner, id: "s-3", languages: ["en", "ja"] }]),
      originalTitle: "Orbital Drift",
      popularity: 5,
      taxonomy: { genres: ["rpg"], themes: ["sci-fi"] },
    },
    {
      ...fixtureGame("fixture-ultimo-imperio", [{ ...inner, id: "s-4", languages: ["pt"] }]),
      originalTitle: "1889: O Último Império",
      popularity: 4,
      taxonomy: { genres: ["rpg"], themes: ["drama"] },
    },
    {
      ...fixtureGame("fixture-loechern", [{ ...inner, id: "s-5", languages: ["de"] }]),
      originalTitle: "Das Land mit den Löchern",
      popularity: 3,
      taxonomy: { genres: ["adventure"], themes: ["mystery"] },
    },
  ];
  const syntheticCatalog = normalizeCatalog(
    { registryVersion: 1, games: Object.fromEntries(syntheticGames.map((g) => [g.slug, g])) },
    syntheticGames.map((g, idx) => ({
      ...listEntry,
      id: `s-${idx}`,
      forkName: `Synth-${idx}`,
      pagesUrl: `https://webrpg.org/Synth-${idx}/index.html`,
      meta: { gameSlug: g.slug, playable: true },
    })),
  );
  const synEn = makeSearchIndex(syntheticCatalog.games, "en");
  const synZh = makeSearchIndex(syntheticCatalog.games, "zh-Hans");
  const synJa = makeSearchIndex(syntheticCatalog.games, "ja");

  assert.deepEqual(searchGames(synEn, "visual novel", { nsfw: true }).map((g) => g.slug), ["vn-horror"]);
  assert.deepEqual(searchGames(synEn, "slice of life", { nsfw: true }).map((g) => g.slug), ["fantasy-adv"]);
  assert.deepEqual(searchGames(synEn, "sci fi", { nsfw: true }).map((g) => g.slug), ["scifi-rpg"]);
  assert.deepEqual(searchGames(synEn, "horror rpg", { nsfw: true }).map((g) => g.slug), ["rpg-horror"]);
  assert.deepEqual(searchGames(synEn, "fantasy adventure", { nsfw: true }).map((g) => g.slug), ["fantasy-adv"]);
  assert.deepEqual(searchGames(synEn, "nocturne horror", { nsfw: true }).map((g) => g.slug), ["rpg-horror"]);
  assert.deepEqual(searchGames(synZh, "恐怖　RPG", { nsfw: true }).map((g) => g.slug), ["rpg-horror"]);

  assert.deepEqual(searchGames(synZh, "恐怖", { nsfw: true }).map((g) => g.slug), ["rpg-horror", "vn-horror"]);
  assert.deepEqual(searchGames(synZh, "角色扮演", { nsfw: true }).map((g) => g.slug), ["rpg-horror", "scifi-rpg", "fixture-ultimo-imperio"]);
  assert.deepEqual(searchGames(synZh, "视觉小说", { nsfw: true }).map((g) => g.slug), ["vn-horror"]);
  assert.deepEqual(searchGames(synJa, "ホラー", { nsfw: true }).map((g) => g.slug), ["rpg-horror", "vn-horror"]);
  assert.deepEqual(searchGames(synJa, "ビジュアルノベル", { nsfw: true }).map((g) => g.slug), ["vn-horror"]);
  assert.deepEqual(searchGames(synJa, "ヒシュアルノヘル", { nsfw: true }), []);

  assert.equal(searchGames(synEn, "1889: O Ultimo Imperio", { nsfw: true })[0]?.slug, "fixture-ultimo-imperio");
  assert.equal(searchGames(synEn, "Das Land mit den Lochern", { nsfw: true })[0]?.slug, "fixture-loechern");

  // Dynamic live-catalog invariants (no hardcoded slugs, titles, or tag combinations).
  const real = normalizeCatalog(rawGames, rawList, snapshot.source);
  const liveTags = [...new Set(real.games.flatMap((g) => [...g.genres, ...g.themes]))].sort();
  for (const locale of LOCALES) {
    const index = makeSearchIndex(real.games, locale);
    for (const tag of liveTags) {
      const expected = real.games.filter((g) => g.genres.includes(tag) || g.themes.includes(tag));
      const hitSlugs = new Set(searchGames(index, taxonomyLabel(tag, locale), { nsfw: true }).map((item) => item.slug));
      for (const game of expected) {
        assert(hitSlugs.has(game.slug), `Localized tag query "${taxonomyLabel(tag, locale)}" (${locale}) missed ${game.slug}`);
      }
    }
  }

  const indexEn = makeSearchIndex(real.games, "en");
  const diacriticWorks = real.games.filter((g) => /[\u0300-\u036f]/.test(g.originalTitle.normalize("NFD")));
  for (const game of diacriticWorks) {
    const asciiQuery = game.originalTitle.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const hits = searchGames(indexEn, asciiQuery, { nsfw: true });
    assert(hits.some((item) => item.slug === game.slug), `ASCII query failed for ${game.slug}: ${asciiQuery}`);
  }

  // Dynamically pick the most common distinct tag pair in the live catalog and verify multi-word AND matching.
  const pairCounts = new Map();
  for (const game of real.games) {
    const tags = [...new Set([...game.genres, ...game.themes])].sort();
    for (let i = 0; i < tags.length; i++) {
      for (let j = i + 1; j < tags.length; j++) {
        const key = `${tags[i]}\0${tags[j]}`;
        pairCounts.set(key, (pairCounts.get(key) || 0) + 1);
      }
    }
  }
  const topPair = [...pairCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "en"))[0];
  if (topPair) {
    const [tagA, tagB] = topPair[0].split("\0");
    const expectedBoth = real.games.filter(
      (g) => (g.genres.includes(tagA) || g.themes.includes(tagA)) && (g.genres.includes(tagB) || g.themes.includes(tagB)),
    );
    const pairQuery = `${taxonomyLabel(tagA, "en")} ${taxonomyLabel(tagB, "en")}`;
    const pairHitSlugs = new Set(searchGames(indexEn, pairQuery, { nsfw: true }).map((item) => item.slug));
    for (const game of expectedBoth) {
      assert(pairHitSlugs.has(game.slug), `Multi-word tag query "${pairQuery}" missed ${game.slug}`);
    }
  }
});

test("search applies 4-tier deterministic ranking with popularity tie-breaking and preserves index privacy", () => {
  const forbiddenKeys = ["popularity", "rating", "editorialRating", "aggregateRating", "assessmentNote"];

  // Deterministic 4-tier ranking on synthetic fixture with inverted popularity, title tie-breaking, null popularity, and NSFW filtering.
  const synthetic = [
    { ...fixtureGame("tag-only-hi", [{ ...inner, id: "id-0", languages: ["en", "zh-Hans"], nsfw: false }]), originalTitle: "Unrelated Alpha", popularity: 10, taxonomy: { genres: ["rpg"], themes: ["survival"] } },
    { ...fixtureGame("tag-only-tie-b", [{ ...inner, id: "id-1", languages: ["en", "zh-Hans"], nsfw: false }]), originalTitle: "Unrelated Zebra", popularity: 5, taxonomy: { genres: ["rpg"], themes: ["survival"] } },
    { ...fixtureGame("tag-only-tie-a", [{ ...inner, id: "id-2", languages: ["en", "zh-Hans"], nsfw: false }]), originalTitle: "Unrelated Beta", popularity: 5, taxonomy: { genres: ["rpg"], themes: ["survival"] } },
    { ...fixtureGame("tag-only-zero", [{ ...inner, id: "id-3", languages: ["en", "zh-Hans"], nsfw: false }]), originalTitle: "Unrelated Zero", popularity: 0, taxonomy: { genres: ["rpg"], themes: ["survival"] } },
    { ...fixtureGame("tag-only-unranked", [{ ...inner, id: "id-4", languages: ["en", "zh-Hans"], nsfw: false }]), originalTitle: "Unrelated Null", popularity: null, taxonomy: { genres: ["rpg"], themes: ["survival"] } },
    { ...fixtureGame("token-match", [{ ...inner, id: "id-5", languages: ["en"], nsfw: false }]), originalTitle: "Campus Survival Story", popularity: 9, taxonomy: { genres: ["rpg"], themes: ["fantasy"] } },
    { ...fixtureGame("prefix-match", [{ ...inner, id: "id-6", languages: ["en"], nsfw: false }]), originalTitle: "Survival Chronicles", popularity: 4, taxonomy: { genres: ["rpg"], themes: ["fantasy"] } },
    { ...fixtureGame("exact-alias", [{ ...inner, id: "id-7", languages: ["en"], nsfw: false }]), originalTitle: "Wilderness Test", aliases: { en: ["Survival"] }, popularity: 2, taxonomy: { genres: ["rpg"], themes: ["fantasy"] } },
    { ...fixtureGame("exact-match", [{ ...inner, id: "id-8", languages: ["en"], nsfw: true }]), originalTitle: "Survival", popularity: 1, contentAdvisory: { nsfw: true }, taxonomy: { genres: ["rpg"], themes: ["fantasy"] } },
  ];
  const syntheticCatalog = normalizeCatalog(
    { registryVersion: 1, games: Object.fromEntries(synthetic.map((g) => [g.slug, g])) },
    synthetic.map((g, idx) => ({ ...listEntry, id: `id-${idx}`, forkName: `Creator-${idx}`, pagesUrl: `https://webrpg.org/Creator-${idx}/index.html`, meta: { gameSlug: g.slug, playable: true } })),
  );
  const syntheticIndex = makeSearchIndex(syntheticCatalog.games, "en");
  assert(syntheticIndex.every((row) => !forbiddenKeys.some((key) => Object.hasOwn(row, key))));

  assert.deepEqual(
    searchGames(syntheticIndex, "Survival", { nsfw: true }).map((g) => g.slug),
    ["exact-alias", "exact-match", "prefix-match", "token-match", "tag-only-hi", "tag-only-tie-a", "tag-only-tie-b", "tag-only-zero", "tag-only-unranked"],
  );
  assert.deepEqual(
    searchGames(syntheticIndex, "Survival", { nsfw: false }).map((g) => g.slug),
    ["exact-alias", "prefix-match", "token-match", "tag-only-hi", "tag-only-tie-a", "tag-only-tie-b", "tag-only-zero", "tag-only-unranked"],
  );
  assert.deepEqual(
    searchGames(syntheticIndex, "", { genre: "survival", language: "zh-Hans", nsfw: true }).map((g) => g.slug),
    ["tag-only-hi", "tag-only-tie-a", "tag-only-tie-b", "tag-only-zero", "tag-only-unranked"],
  );

  // Dynamic live-catalog invariants: index privacy, filtered popularity ordering, and exact-title precedence.
  const real = normalizeCatalog(rawGames, rawList, snapshot.source);
  for (const locale of LOCALES) {
    const idx = makeSearchIndex(real.games, locale);
    assert(idx.every((row) => !forbiddenKeys.some((key) => Object.hasOwn(row, key))));
  }

  const indexEn = makeSearchIndex(real.games, "en");
  const indexZh = makeSearchIndex(real.games, "zh-Hans");
  const orderedLive = sortedGames(real.games, "en");

  // Dynamically pick a (genre, language) filter pair with >= 2 games (preferring distinct popularity levels).
  const filterCounts = new Map();
  for (const game of real.games) {
    const tags = new Set([...game.genres, ...game.themes]);
    for (const tag of tags) {
      for (const lang of new Set(game.languages)) {
        const key = `${tag}\0${lang}`;
        const bucket = filterCounts.get(key) || { count: 0, pops: new Set() };
        bucket.count += 1;
        bucket.pops.add(game.popularity ?? -1);
        filterCounts.set(key, bucket);
      }
    }
  }
  const bestFilter = [...filterCounts.entries()]
    .filter(([, stats]) => stats.count >= 2)
    .sort((a, b) => b[1].pops.size - a[1].pops.size || b[1].count - a[1].count || a[0].localeCompare(b[0], "en"))[0];
  const filterOpts = bestFilter
    ? { genre: bestFilter[0].split("\0")[0], language: bestFilter[0].split("\0")[1], nsfw: true }
    : { nsfw: true };
  const filtered = searchGames(indexZh, "", filterOpts);
  const expectedFiltered = orderedLive.filter(
    (g) => (!filterOpts.genre || g.genres.includes(filterOpts.genre) || g.themes.includes(filterOpts.genre))
      && (!filterOpts.language || g.languages.includes(filterOpts.language)),
  );
  assert.deepEqual(filtered.map((g) => g.slug), expectedFiltered.map((g) => g.slug));

  // Dynamically pick a live game whose normalized title is unique among higher-ranked works and matches >= 2 works.
  const exactTitlesOf = (g) => new Set([g.slug, ...Object.values(g.titleByLocale), g.originalTitle, ...(g.aliases || [])].map(normalizeSearchText).filter(Boolean));
  const liveExactCandidate = orderedLive.find((game, idx) => {
    const normTitle = normalizeSearchText(game.titleByLocale.en);
    if (!normTitle) return false;
    if (orderedLive.slice(0, idx).some((higher) => exactTitlesOf(higher).has(normTitle))) return false;
    return orderedLive.some((other) => other.slug !== game.slug && (
      normalizeSearchText(other.titleByLocale.en).includes(normTitle)
      || [...other.genres, ...other.themes].some((t) => normalizeSearchText(taxonomyLabel(t, "en")) === normTitle)
    ));
  });
  if (liveExactCandidate) {
    const hits = searchGames(indexEn, liveExactCandidate.titleByLocale.en, { nsfw: true });
    assert.equal(hits[0]?.slug, liveExactCandidate.slug);
    assert(hits.length > 1);
  }
});

test("sparse no-taxonomy catalog stress test: search, ranking, filtering, and privacy still function with empty genres and themes", () => {
  const forbiddenKeys = ["popularity", "rating", "editorialRating", "aggregateRating", "assessmentNote"];
  const sparseGames = [
    {
      ...fixtureGame("sparse-dev-match", [{ ...inner, id: "sp-0", languages: ["en", "zh-Hans"], nsfw: false }]),
      originalTitle: "Untagged Chronicle",
      developers: [{ name: "Eclipse Works", url: null }],
      popularity: 9,
      taxonomy: { genres: [], themes: [] },
    },
    {
      ...fixtureGame("sparse-token-match", [{ ...inner, id: "sp-1", languages: ["en", "ja"], nsfw: false }]),
      originalTitle: "Moonlight Eclipse Story",
      popularity: 8,
      taxonomy: { genres: [], themes: [] },
    },
    {
      ...fixtureGame("sparse-prefix-match", [{ ...inner, id: "sp-2", languages: ["en"], nsfw: false }]),
      originalTitle: "Eclipse Rising",
      popularity: 4,
      taxonomy: { genres: [], themes: [] },
    },
    {
      ...fixtureGame("sparse-exact-alias", [{ ...inner, id: "sp-3", languages: ["zh-Hans"], nsfw: false }]),
      originalTitle: "Shadow Horizon",
      aliases: { en: ["Eclipse"], "zh-Hans": ["日蚀"] },
      popularity: 2,
      taxonomy: undefined,
    },
    {
      ...fixtureGame("sparse-exact-title", [{ ...inner, id: "sp-4", languages: ["en"], nsfw: true }]),
      originalTitle: "Eclipse",
      popularity: 1,
      contentAdvisory: { nsfw: true },
      taxonomy: { genres: [], themes: [] },
    },
    {
      ...fixtureGame("sparse-diacritic", [{ ...inner, id: "sp-5", languages: ["pt"], nsfw: false }]),
      originalTitle: "1889: O Último Império",
      popularity: null,
      taxonomy: { genres: [], themes: [] },
    },
  ];
  const sparseCatalog = normalizeCatalog(
    { registryVersion: 1, games: Object.fromEntries(sparseGames.map((g) => [g.slug, g])) },
    sparseGames.map((g, idx) => ({
      ...listEntry,
      id: `sp-${idx}`,
      forkName: `Sparse-${idx}`,
      pagesUrl: `https://webrpg.org/Sparse-${idx}/index.html`,
      meta: { gameSlug: g.slug, playable: true },
    })),
  );

  assert.equal(sparseCatalog.games.length, sparseGames.length);
  assert(sparseCatalog.games.every((g) => g.genres.length === 0 && g.themes.length === 0));
  const sparseSlugs = [...new Set(sparseCatalog.games.flatMap((g) => [...g.genres, ...g.themes]))];
  assert.equal(sparseSlugs.length, 0);

  for (const locale of LOCALES) {
    const idx = makeSearchIndex(sparseCatalog.games, locale);
    assert.equal(idx.length, sparseGames.length);
    assert(idx.every((row) => row.genres.length === 0 && row.themes.length === 0));
    assert(idx.every((row) => !forbiddenKeys.some((key) => Object.hasOwn(row, key))));
    assert.deepEqual(
      idx.map((row) => row.slug),
      sortedGames(sparseCatalog.games, locale).map((g) => g.slug),
    );
  }

  const indexEn = makeSearchIndex(sparseCatalog.games, "en");
  const indexZh = makeSearchIndex(sparseCatalog.games, "zh-Hans");

  assert.deepEqual(
    searchGames(indexEn, "Eclipse", { nsfw: true }).map((g) => g.slug),
    ["sparse-exact-alias", "sparse-exact-title", "sparse-prefix-match", "sparse-token-match", "sparse-dev-match"],
  );
  assert.deepEqual(
    searchGames(indexEn, "Eclipse", { nsfw: false }).map((g) => g.slug),
    ["sparse-exact-alias", "sparse-prefix-match", "sparse-token-match", "sparse-dev-match"],
  );
  assert.deepEqual(
    searchGames(indexEn, "eclipse works", { nsfw: true }).map((g) => g.slug),
    ["sparse-dev-match"],
  );
  assert.deepEqual(
    searchGames(indexEn, "1889: O Ultimo Imperio", { nsfw: true }).map((g) => g.slug),
    ["sparse-diacritic"],
  );
  assert.deepEqual(
    searchGames(indexZh, "日蚀", { nsfw: true }).map((g) => g.slug),
    ["sparse-exact-alias"],
  );
  assert.deepEqual(
    searchGames(indexZh, "", { language: "zh-Hans", nsfw: true }).map((g) => g.slug),
    ["sparse-dev-match", "sparse-exact-alias"],
  );
  assert.deepEqual(searchGames(indexEn, "", { genre: "rpg", nsfw: true }), []);
});

test("translated-title exact-match collision preserves equal-tier popularity order in tagged and tagless catalogs", () => {
  for (const taxonomy of [{ genres: ["rpg"], themes: ["survival"] }, { genres: [], themes: [] }]) {
    const games = [
      {
        ...fixtureGame("survival-chronicles", [{ ...inner, id: "tc-0", languages: ["en", "zh-Hans"], nsfw: false }]),
        originalTitle: "Survival Chronicles",
        translatedTitles: { "zh-Hans": "Survival" },
        popularity: 10,
        taxonomy,
      },
      {
        ...fixtureGame("survival", [{ ...inner, id: "tc-1", languages: ["en"], nsfw: false }]),
        originalTitle: "Survival",
        popularity: 5,
        taxonomy,
      },
    ];
    const catalog = normalizeCatalog(
      { registryVersion: 1, games: Object.fromEntries(games.map((g) => [g.slug, g])) },
      games.map((g, idx) => ({
        ...listEntry,
        id: `tc-${idx}`,
        forkName: `Collision-${idx}`,
        pagesUrl: `https://webrpg.org/Collision-${idx}/index.html`,
        meta: { gameSlug: g.slug, playable: true },
      })),
    );
    const ordered = sortedGames(catalog.games, "en");
    const indexEn = makeSearchIndex(catalog.games, "en");

    // Both games share Tier 0 exact match for "Survival" (via zh-Hans translated title vs English title),
    // so equal-tier editorial popularity order must return [survival-chronicles, survival].
    assert.deepEqual(
      searchGames(indexEn, "Survival", { nsfw: true }).map((g) => g.slug),
      ["survival-chronicles", "survival"],
    );

    // Exact-title oracle considering all Object.values(titleByLocale) must not expect lower-popularity "survival" at rank 1.
    const exactTitlesOf = (g) => new Set([g.slug, ...Object.values(g.titleByLocale), g.originalTitle, ...(g.aliases || [])].map(normalizeSearchText).filter(Boolean));
    assert(exactTitlesOf(ordered[0]).has(normalizeSearchText(ordered[1].titleByLocale.en)));
  }
});

test("unknown taxonomy tags fall back consistently across locales and remain searchable", () => {
  const unknownTag = "future-genre";
  assert(!Object.hasOwn(TAXONOMY, unknownTag));
  for (const locale of LOCALES) {
    assert.equal(taxonomyLabel(unknownTag, locale), "future genre");
  }
  assert.deepEqual(taxonomySearchTerms(unknownTag), ["future-genre", "future genre"]);

  const games = [
    {
      ...fixtureGame("future-tagged", [{ ...inner, id: "ut-0", languages: ["en", "ja"], nsfw: false }]),
      originalTitle: "Chrono Drift",
      popularity: 6,
      taxonomy: { genres: [unknownTag], themes: [] },
    },
    {
      ...fixtureGame("known-tagged", [{ ...inner, id: "ut-1", languages: ["en", "ja"], nsfw: false }]),
      originalTitle: "Classic Quest",
      popularity: 9,
      taxonomy: { genres: ["rpg"], themes: ["fantasy"] },
    },
  ];
  const catalog = normalizeCatalog(
    { registryVersion: 1, games: Object.fromEntries(games.map((g) => [g.slug, g])) },
    games.map((g, idx) => ({
      ...listEntry,
      id: `ut-${idx}`,
      forkName: `UnknownTag-${idx}`,
      pagesUrl: `https://webrpg.org/UnknownTag-${idx}/index.html`,
      meta: { gameSlug: g.slug, playable: true },
    })),
  );

  for (const locale of LOCALES) {
    const idx = makeSearchIndex(catalog.games, locale);
    assert.deepEqual(
      searchGames(idx, taxonomyLabel(unknownTag, locale), { nsfw: true }).map((g) => g.slug),
      ["future-tagged"],
    );
    assert.deepEqual(
      searchGames(idx, unknownTag, { nsfw: true }).map((g) => g.slug),
      ["future-tagged"],
    );
  }
});