import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  normalizeCatalog, canIndexGameLocale, registerAdapter, adaptGameV1,
  makeSearchIndex, searchGames, sortedGames, LOCALES, PAGE_SIZE,
} from "../scripts/catalog-core.mjs";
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