import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { taxonomyLabel } from "../src/i18n/taxonomy.ts";
import { normalizeSearchText } from "../src/lib/search.ts";

const root = process.cwd();
const base = process.env.WEBRPG_PREVIEW_URL || "http://127.0.0.1:4329";
const edgePath = process.env.BROWSER_PATH || (process.platform === "win32"
  ? "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
  : (existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : "/usr/bin/chromium"));
const images = join(root, ".cache", "ui");
mkdirSync(images, {recursive:true});
const gameCatalog = JSON.parse(readFileSync(join(root, ".cache", "catalog.json"), "utf8"));
const enCollator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
const rankGames = (games) => [...games].sort((a, b) => (b.popularity ?? -1) - (a.popularity ?? -1) || enCollator.compare(a.titleByLocale.en, b.titleByLocale.en) || a.slug.localeCompare(b.slug, "en"));
const orderedCatalog = rankGames(gameCatalog.games);
const hasSimilarGame = (candidate) => gameCatalog.games.some((other) => other.slug !== candidate.slug && other.nsfw === candidate.nsfw && [...candidate.genres, ...candidate.themes].some((t) => other.genres.includes(t) || other.themes.includes(t)));
const sampleGame = orderedCatalog.find((g) => g.indexable.en && g.instances.some((i) => i.available === true && !i.needsReview && i.playUrl) && g.instances.some((i) => i.sourceRepoUrl) && hasSimilarGame(g))
  || orderedCatalog.find((g) => g.indexable.en && g.instances.some((i) => i.available === true && !i.needsReview && i.playUrl) && g.instances.some((i) => i.sourceRepoUrl))
  || orderedCatalog.find((g) => g.indexable.en && g.instances.some((i) => i.available === true && !i.needsReview && i.playUrl))
  || orderedCatalog.find((g) => g.instances.some((i) => i.available === true && !i.needsReview && i.playUrl));
assert(sampleGame, "Catalog must include at least one playable game");
const sampleRunUrl = sampleGame.instances.find((instance) => instance.available === true && !instance.needsReview && instance.playUrl)?.playUrl;
const eligibleInternalPlayUrls = gameCatalog.games
  .flatMap((g) => g.instances)
  .filter((i) => i.type === "internal" && i.available === true && !i.needsReview && i.playUrl)
  .map((i) => i.playUrl);
const samplePlayUrl = eligibleInternalPlayUrls.find((url) => /\.html$/i.test(new URL(url).pathname)) || eligibleInternalPlayUrls[0];
assert(samplePlayUrl, "Catalog must include at least one eligible internal play URL");
const tagCounts = new Map();
for (const g of gameCatalog.games) {
  for (const tag of new Set([...g.genres, ...g.themes])) tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
}
const sampleTag = [...tagCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "en"))[0]?.[0] || null;
const languageCounts = new Map();
for (const g of gameCatalog.games) {
  for (const lang of new Set(g.languages)) languageCounts.set(lang, (languageCounts.get(lang) || 0) + 1);
}
const rankedLanguages = [...languageCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "en")).map(([lang]) => lang);
const sampleLanguage = rankedLanguages.find((lang) => {
  const matching = gameCatalog.games.filter((g) => g.languages.includes(lang));
  return matching.some((g) => g.nsfw === false) && matching.some((g) => g.nsfw !== false);
}) || rankedLanguages[0];
assert(sampleLanguage, "Catalog must include at least one playable language");
const preview = process.env.WEBRPG_PREVIEW_URL ? null : spawn(process.execPath, [join(root, "node_modules", "astro", "bin", "astro.mjs"), "preview", "--host", "127.0.0.1", "--port", "4329"], {
  cwd: root, stdio: "ignore", windowsHide: true, env: {...process.env, ASTRO_TELEMETRY_DISABLED:"1"},
});
let ready = false;
for (let attempt = 0; attempt < 40; attempt++) {
  try { const response = await fetch(base + "/en/", {signal:AbortSignal.timeout(2000)}); if (response.ok) {ready=true;break;} }
  catch { /* Preview server warming up */ }
  await new Promise((resolve)=>setTimeout(resolve,250));
}
if (!ready) { preview?.kill(); throw new Error("Local Astro preview did not become ready at " + base); }
const browser = await chromium.launch({executablePath:edgePath,headless:true,args:["--no-sandbox"]});
const failures = [];
let tests = 0;
const check = async (name, fn) => {
  try { await fn(); console.log("PASS " + name); tests++; }
  catch (error) { console.error("FAIL " + name + ": " + error.message); failures.push({name,error:String(error)}); }
};
const http = (path) => base + path;
const waitForImage = (page) => page.locator("img.brand-mark").first().waitFor({state:"visible",timeout:20000});
try {
  const ctx = await browser.newContext({viewport:{width:1440,height:900},locale:"en-US"});
  const page = await ctx.newPage();
  const errors=[];
  page.on("pageerror", (error)=>errors.push(error.message));
  await check("Sitemap Index and Catalog/Play URLsets return XML 200 and robots points to the index",async()=>{
    const pages=[
      ["/sitemap.xml","sitemapindex",2],
      ["/sitemap-catalog.xml","urlset",null],
      ["/sitemap-play.xml","urlset",null],
    ];
    const urls={};
    for(const [path,rootTag,expected] of pages){
      const response=await page.request.get(http(path),{timeout:25000});
      assert.equal(response.status(),200,path);
      // Astro/GitHub Pages serve prerendered .xml as text/xml in some static hosts.
      // API routes explicitly declare application/xml; both are valid XML media types.
      assert.match(response.headers()["content-type"]||"",/^(?:application|text)\/xml(?:;|$)/i,path);
      const xml=await response.text();
      const parsed=await page.evaluate((source)=>{
        const doc=new DOMParser().parseFromString(source,"application/xml");
        const root=doc.documentElement;
        const locs=[...root.querySelectorAll("loc")].map(node=>node.textContent);
        return {root:root.localName,namespace:root.namespaceURI,error:doc.querySelector("parsererror")?.textContent,locs};
      },xml);
      assert(!parsed.error,path+": malformed XML "+parsed.error);
      assert.equal(parsed.root,rootTag);
      assert.equal(parsed.namespace,"http://www.sitemaps.org/schemas/sitemap/0.9");
      if(expected!==null)assert.equal(parsed.locs.length,expected);
      assert.equal(new Set(parsed.locs).size,parsed.locs.length);
      assert(parsed.locs.every(url=>url.startsWith("https://webrpg.org/")));
      urls[path]=parsed.locs;
    }
    assert.deepEqual(urls["/sitemap.xml"],[
      "https://webrpg.org/sitemap-catalog.xml","https://webrpg.org/sitemap-play.xml",
    ]);
    assert(urls["/sitemap-catalog.xml"].includes("https://webrpg.org/en/game/"+sampleGame.slug+"/"));
    assert(urls["/sitemap-play.xml"].includes(samplePlayUrl));
    assert(!urls["/sitemap-catalog.xml"].some(url=>urls["/sitemap-play.xml"].includes(url)));
    const robots=await page.request.get(http("/robots.txt"));
    assert.equal(robots.status(),200);
    assert.equal((await robots.text()).match(/^Sitemap: .*$/gm)?.length,1);
  });
  await check("Root and English home return real 200 HTML, no client redirect",async()=>{
    const rootResponse=await page.goto(http("/"),{waitUntil:"domcontentloaded",timeout:35000});
    assert.equal(rootResponse.status(),200);
    assert.equal(new URL(page.url()).pathname,"/");
    assert.equal(await page.locator('link[rel="canonical"]').getAttribute("href"),"https://webrpg.org/en/");
    assert(await page.locator("main .game-card").count()>0);
    // Browser DOM may relocate React preload hints during navigation. The dist auditor separately
    // requires byte-identical static <main> for / and /en/; compare visible content and links here.
    const rootMain=await page.locator("main").innerText();
    const rootLinks=await page.locator("main a[href]").evaluateAll((nodes)=>nodes.map(node=>node.getAttribute("href")));
    const englishResponse=await page.goto(http("/en/"),{waitUntil:"domcontentloaded",timeout:35000});
    assert.equal(englishResponse.status(),200);
    assert.equal(await page.locator("main").innerText(),rootMain);
    assert.deepEqual(await page.locator("main a[href]").evaluateAll((nodes)=>nodes.map(node=>node.getAttribute("href"))),rootLinks);
    assert.equal(await page.locator('html').getAttribute("lang"),"en");
    await waitForImage(page);
    await page.screenshot({path:join(images,"desktop-en.png"),fullPage:false});
  });
  await check("Native links, 36 cards per first page, second page and direct game detail",async()=>{
    assert.equal(await page.locator(".game-card").count(),36);
    assert.equal(await page.locator('.pager a[href="/en/page/2/"]').count()>0,true);
    const r=await page.goto(http("/en/page/2/"),{waitUntil:"domcontentloaded"});
    assert.equal(r.status(),200);
    assert.equal(await page.locator(".game-card").count(),36);
    const detail=await page.goto(http("/ja/game/" + sampleGame.slug + "/"),{waitUntil:"domcontentloaded"});
    assert.equal(detail.status(),200);
    assert.equal(await page.locator('html').getAttribute('lang'),"ja");
    assert(await page.locator("#versions .instance-play[href]").evaluateAll((nodes, url) => nodes.some((element) => element.getAttribute("href") === url), sampleRunUrl));
    assert.equal(await page.locator('meta[name="robots"]').getAttribute('content'),sampleGame.indexable.ja ? "index,follow" : "noindex,follow");
    assert.equal(await page.locator('.language-switch a[data-webrpg-language="en"]').getAttribute('href'),"/en/game/" + sampleGame.slug + "/");
    await page.screenshot({path:join(images,"desktop-detail-ja.png"),fullPage:false});
  });
  await check("All three languages, tags, playable languages, and exact 404 (no SPA catch-all)",async()=>{
    const paths=[
      "/zh-Hans/",
      "/ja/",
      ...(sampleTag?["/en/tags/"+sampleTag+"/"]:[]),
      "/en/languages/"+sampleLanguage+"/",
      "/en/nsfw/adult/",
      "/en/nsfw/unknown/",
      "/en/nsfw/safe/",
    ];
    for(const path of paths){
      const response=await page.goto(http(path),{waitUntil:"domcontentloaded"});
      assert.equal(response.status(),200,path);
      assert(await page.locator("h1").count()>0,path);
    }
    const invalid=await page.goto(http("/fr/game/" + sampleGame.slug + "/"),{waitUntil:"domcontentloaded"});
    assert.equal(invalid.status(),404);
    const invalidSlug=await page.goto(http("/en/game/definitely-not-a-real-game/"),{waitUntil:"domcontentloaded"});
    assert.equal(invalidSlug.status(),404);
  });
  await check("Responsive covers choose image-proxy widths from layout and device DPR, preserving SEO originals",async()=>{
    const choices=[];
    for (const [viewportWidth,dpr] of [[1440,1],[1440,2],[390,3]]) {
      const context=await browser.newContext({viewport:{width:viewportWidth,height:900},deviceScaleFactor:dpr});
      try {
        const imgPage=await context.newPage();
        const response=await imgPage.goto(http("/en/"),{waitUntil:"domcontentloaded",timeout:35000});
        assert.equal(response.status(),200);
        const image=imgPage.locator('.game-card .cover-image[src*="i.ravelloh.com/webrpg.org/"]').first();
        await image.scrollIntoViewIfNeeded();
        await imgPage.waitForFunction(()=>document.querySelector('.game-card .cover-image[src*="i.ravelloh.com/webrpg.org/"]')?.currentSrc?.includes("i.ravelloh.com/webrpg.org/"),{timeout:25000});
        const info=await image.evaluate((el)=>({
          src:el.getAttribute("src"),srcSet:el.getAttribute("srcset"),sizes:el.getAttribute("sizes"),
          currentSrc:el.currentSrc,displayWidth:el.getBoundingClientRect().width,
        }));
        assert(info.src.includes("?w=384"),JSON.stringify(info));
        assert.deepEqual(info.srcSet.split(", ").map(candidate=>Number(candidate.match(/(\d+)w$/)[1])),[384,640,1080],"Card must use the reduced width set");
        assert(info.sizes.includes("vw"),"Sizes must describe actual viewport/layout breakpoints");
        const selected=Number(new URL(info.currentSrc).searchParams.get("w"));
        assert([384,640,1080].includes(selected),JSON.stringify(info));
        assert(selected >= Math.round(info.displayWidth*dpr*.7),"Selected resource should cover DPR: "+JSON.stringify(info));
        choices.push({viewportWidth,dpr,selected});
      } finally {await context.close();}
    }
    assert(choices[1].selected>choices[0].selected,JSON.stringify(choices));
    const example=gameCatalog.games.find(g=>g.coverUrl?.startsWith("https://webrpg.org/"));
    assert(example);
    await page.goto(http("/en/game/"+example.slug+"/"),{waitUntil:"domcontentloaded"});
    const cover=page.locator(".detail-cover .cover-image");
    assert((await cover.getAttribute("src")).includes("i.ravelloh.com/webrpg.org/"));
    assert.deepEqual((await cover.getAttribute("srcset")).split(", ").map(candidate=>Number(candidate.match(/(\d+)w$/)[1])),[640,1080],"Detail must use the reduced width set");
    assert((await cover.getAttribute("sizes")).includes("500px"));
    assert.equal(await page.locator('meta[property="og:image"]').getAttribute("content"),example.coverUrl,
      "Canonical social metadata should retain the original immutable source");
  });
  await check("Desktop theme loads exact pixel font and warm card backgrounds",async()=>{
    await page.goto(http("/en/"),{waitUntil:"domcontentloaded"});
    const s=await page.locator(".game-card").first().evaluate((element)=>{
      const css=getComputedStyle(element);
      return {background:css.backgroundImage,color:css.color,font:getComputedStyle(document.body).fontFamily, width:element.getBoundingClientRect().width};
    });
    assert(s.font.toLowerCase().includes("zpix"),s.font);
    assert(s.background.includes("gradient"),s.background);
    assert(s.width>290,s.width);
    const header=await page.locator(".catalog-intro-card").evaluate(el=>({background:getComputedStyle(el).backgroundColor,color:getComputedStyle(el.querySelector("h1")).color}));
    assert(header.background.includes("255, 240, 200"),JSON.stringify(header));
    assert(header.color.includes("36, 22, 13"),JSON.stringify(header));
  });
  await check("React search island lazy-loads full catalog, including last paginated game",async()=>{
    await page.goto(http("/en/"),{waitUntil:"domcontentloaded"});
    await page.locator("astro-island:not([ssr]) .search-bar-button").click();
    await page.locator(".search-panel .search-head input").waitFor({state:"visible",timeout:20000});
    await page.waitForFunction(()=>document.querySelector(".result-count")!==null,{timeout:25000});
    const last=[...gameCatalog.games].sort((a,b)=>a.titleByLocale.en.localeCompare(b.titleByLocale.en,"en",{sensitivity:"base",numeric:true})||a.slug.localeCompare(b.slug)).at(-1);
    await page.locator('.search-head input').fill(last.slug);
    const target=page.locator('.search-results a[href="/en/game/'+last.slug+'/"]');
    await target.waitFor({state:"visible",timeout:10000});
    await page.locator(".search-head button").click();
    assert.equal(await page.locator(".search-panel").count(),0);
  });
  await check("Search combined language / genre filters and adult classification opt-in",async()=>{
    await page.locator("astro-island:not([ssr]) .search-bar-button").click();
    await page.waitForFunction(()=>!!document.querySelector(".result-count"),{timeout:20000});
    const selects=page.locator(".search-filters select");
    await selects.nth(1).selectOption(sampleLanguage);
    const text=await page.locator(".result-count").innerText();
    assert(text.match(/\d+/),text);
    const safeCount=Number(text.match(/\d+/)[0]);
    const checkbox=page.locator('.search-filters input[type="checkbox"]');
    assert(await checkbox.isChecked(),"Search should include adult/unrated by default");
    const checkedStyles=await checkbox.evaluate((el)=>({bg:getComputedStyle(el).backgroundColor,border:getComputedStyle(el).borderTopWidth}));
    assert.equal(checkedStyles.border,"2px");
    assert(checkedStyles.bg.includes("47, 123, 99"),JSON.stringify(checkedStyles));
    await checkbox.uncheck();
    const filtered=Number((await page.locator(".result-count").innerText()).match(/\d+/)[0]);
    assert(filtered<=safeCount);
    await checkbox.check();
    const widened=Number((await page.locator(".result-count").innerText()).match(/\d+/)[0]);
    assert.equal(widened,safeCount);
    await page.locator(".search-head button").click();
  });
  await check("Search has reachable results beyond first 60 and never hijacks select or IME Enter", async()=>{
    await page.goto(http("/en/"),{waitUntil:"domcontentloaded"});
    await page.locator("astro-island:not([ssr]) .search-bar-button").click();
    await page.locator(".result-count").waitFor({state:"visible",timeout:20000});
    const count=Number((await page.locator(".result-count").innerText()).match(/\d+/)[0]);
    assert(count>60);
    while (await page.locator(".search-more").count()) await page.locator(".search-more").click();
    assert.equal(await page.locator('.search-results a[role="option"]').count(),count);
    const path=new URL(page.url()).pathname;
    const selector=page.locator(".search-filters select").first();
    await selector.focus();
    await page.keyboard.press("Enter");
    assert.equal(new URL(page.url()).pathname,path);
    const input=page.locator(".search-head input");
    await input.fill(sampleGame.slug);
    await page.locator(".search-results a[role=option]").first().waitFor({state:"visible"});
    await input.dispatchEvent("compositionstart");
    await input.press("Enter");
    assert.equal(new URL(page.url()).pathname,path);
    await input.dispatchEvent("compositionend");
    await page.locator(".search-head button").click();
  });
  await check("Search supports localized CJK tags, multi-word/diacritic queries, exact-title ranking, and popularity-ordered filters", async()=>{
    const searchCollator=new Intl.Collator("en",{sensitivity:"base",numeric:true});
    const rankByPopularity=(games)=>[...games].sort((a,b)=>(b.popularity??-1)-(a.popularity??-1)||searchCollator.compare(a.titleByLocale.en,b.titleByLocale.en)||a.slug.localeCompare(b.slug,"en"));
    const orderedGames=rankByPopularity(gameCatalog.games);
    const hasTag=(g,tag)=>g.genres.includes(tag)||g.themes.includes(tag);
    const allLiveTags=[...new Set(gameCatalog.games.flatMap(g=>[...g.genres,...g.themes]))].sort();

    // Dynamically pick qualifying live examples from the current catalog.
    const pairCounts=new Map();
    for(const game of gameCatalog.games){
      const tags=[...new Set([...game.genres,...game.themes])].sort();
      for(let i=0;i<tags.length;i++){
        for(let j=i+1;j<tags.length;j++){
          if(normalizeSearchText(taxonomyLabel(tags[i],"en"))===normalizeSearchText(taxonomyLabel(tags[j],"en"))) continue;
          const key=`${tags[i]}\0${tags[j]}`;
          pairCounts.set(key,(pairCounts.get(key)||0)+1);
        }
      }
    }
    const bestPair=[...pairCounts.entries()].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0],"en"))[0];

    const diacriticGames=orderedGames.filter(g=>/[\u0300-\u036f]/.test(g.originalTitle.normalize("NFD"))&&normalizeSearchText(g.originalTitle).length>0);
    const diacriticGame=diacriticGames.find(g=>/^[\x20-\x7e]+$/.test(g.originalTitle.normalize("NFD").replace(/[\u0300-\u036f]/g,"")))||diacriticGames[0];

    const exactKeysOf=(g)=>new Set([g.slug,...Object.values(g.titleByLocale),g.originalTitle,...(g.aliases||[])].map(normalizeSearchText).filter(Boolean));
    const exactCandidates=orderedGames.map((game,idx)=>{
      const normTitle=normalizeSearchText(game.titleByLocale.en);
      if(!normTitle) return null;
      if(orderedGames.slice(0,idx).some(higher=>exactKeysOf(higher).has(normTitle))) return null;
      const otherMatches=orderedGames.filter(other=>other.slug!==game.slug&&(
        normalizeSearchText(other.titleByLocale.en).includes(normTitle)
        ||[...other.genres,...other.themes].some(t=>normalizeSearchText(taxonomyLabel(t,"en"))===normTitle)
      ));
      const beatsHigherPop=otherMatches.some(other=>(other.popularity??-1)>(game.popularity??-1));
      return {game,otherCount:otherMatches.length,beatsHigherPop};
    }).filter(Boolean);
    const exactCandidate=exactCandidates.find(c=>c.beatsHigherPop)||exactCandidates.find(c=>c.otherCount>0)||exactCandidates[0];
    assert(exactCandidate,"Catalog must include at least one game for exact-title search verification");

    // 1. English: multi-word cross-field, diacritic folding, and exact title ranking at rank 1.
    await page.goto(http("/en/"),{waitUntil:"domcontentloaded"});
    await page.locator("astro-island:not([ssr]) .search-bar-button").click();
    await page.locator(".result-count").waitFor({state:"visible",timeout:20000});
    const input=page.locator(".search-head input");
    if(bestPair){
      const [tagA,tagB]=bestPair[0].split("\0");
      const expectedBothCount=bestPair[1];
      const pairQuery=`${taxonomyLabel(tagA,"en")} ${taxonomyLabel(tagB,"en")}`;
      await input.fill(pairQuery);
      await page.waitForFunction(()=>document.querySelectorAll('.search-results a[role="option"]').length>0,{timeout:10000});
      const pairResultCount=Number((await page.locator(".result-count").innerText()).match(/\d+/)[0]);
      assert(pairResultCount>=expectedBothCount,`Expected at least ${expectedBothCount} hits for "${pairQuery}", got ${pairResultCount}`);
    }
    if(diacriticGame){
      const asciiQuery=diacriticGame.originalTitle.normalize("NFD").replace(/[\u0300-\u036f]/g,"");
      await input.fill(asciiQuery);
      await page.locator('.search-results a[href="/en/game/'+diacriticGame.slug+'/"]').waitFor({state:"visible",timeout:10000});
    }
    await input.fill(exactCandidate.game.titleByLocale.en);
    await page.waitForFunction(
      (expectedHref)=>document.querySelector('.search-results a[role="option"]')?.getAttribute("href")===expectedHref,
      "/en/game/"+exactCandidate.game.slug+"/",
      {timeout:10000},
    );
    if(exactCandidate.otherCount>0){
      const exactResultCount=Number((await page.locator(".result-count").innerText()).match(/\d+/)[0]);
      assert(exactResultCount>=2,`Expected exact-title query "${exactCandidate.game.titleByLocale.en}" to also match partial/tag results`);
    }
    await page.screenshot({path:join(images,"search-en-exact.png"),fullPage:false});
    await page.locator(".search-head button").click();

    // 2. zh-Hans: dynamic CJK tag query (when qualifying tags exist) and exact popularity-ordered filtered browse.
    const zhTags=allLiveTags
      .filter(tag=>/[\u4e00-\u9fff]/.test(taxonomyLabel(tag,"zh-Hans")))
      .map(tag=>({tag,label:taxonomyLabel(tag,"zh-Hans"),count:gameCatalog.games.filter(g=>hasTag(g,tag)).length,hyphenated:tag.includes("-")}))
      .sort((a,b)=>Number(b.hyphenated)-Number(a.hyphenated)||b.count-a.count||a.tag.localeCompare(b.tag,"en"));
    const zhTag=zhTags[0];
    await page.goto(http("/zh-Hans/"),{waitUntil:"domcontentloaded"});
    await page.locator("astro-island:not([ssr]) .search-bar-button").click();
    await page.locator(".result-count").waitFor({state:"visible",timeout:20000});
    const zhInput=page.locator(".search-head input");
    if(zhTag){
      await zhInput.fill(zhTag.label);
      await page.waitForFunction(()=>document.querySelectorAll('.search-results a[role="option"]').length>0,{timeout:10000});
      const zhTagCount=Number((await page.locator(".result-count").innerText()).match(/\d+/)[0]);
      assert(zhTagCount>=zhTag.count,`Expected at least ${zhTag.count} zh-Hans hits for ${zhTag.label}, got ${zhTagCount}`);
      await page.screenshot({path:join(images,"search-zh-tag.png"),fullPage:false});
    }

    const filterPairs=new Map();
    for(const game of gameCatalog.games){
      const tags=new Set([...game.genres,...game.themes]);
      for(const tag of tags){
        for(const lang of new Set(game.languages)){
          const key=`${tag}\0${lang}`;
          const bucket=filterPairs.get(key)||{count:0,pops:new Set()};
          bucket.count+=1;
          bucket.pops.add(game.popularity??-1);
          filterPairs.set(key,bucket);
        }
      }
    }
    const bestFilter=[...filterPairs.entries()]
      .filter(([,stats])=>stats.count>=2)
      .sort((a,b)=>b[1].pops.size-a[1].pops.size||b[1].count-a[1].count||a[0].localeCompare(b[0],"en"))[0];
    await zhInput.fill("");
    const selects=page.locator(".search-filters select");
    let expectedFiltered=orderedGames;
    if(bestFilter){
      const [filterTag,filterLang]=bestFilter[0].split("\0");
      await selects.nth(0).selectOption(filterTag);
      await selects.nth(1).selectOption(filterLang);
      expectedFiltered=orderedGames.filter(g=>hasTag(g,filterTag)&&g.languages.includes(filterLang));
    }else if(sampleLanguage){
      await selects.nth(1).selectOption(sampleLanguage);
      expectedFiltered=orderedGames.filter(g=>g.languages.includes(sampleLanguage));
    }
    await page.waitForFunction(
      (expectedCount)=>Number(document.querySelector(".result-count")?.textContent?.match(/\d+/)?.[0])===expectedCount,
      expectedFiltered.length,
      {timeout:10000},
    );
    const filteredSlugs=await page.locator('.search-results a[role="option"]').evaluateAll(
      (els)=>els.slice(0,10).map(el=>el.getAttribute("href").split("/game/")[1].split("/")[0]),
    );
    assert.deepEqual(
      filteredSlugs,
      expectedFiltered.slice(0,filteredSlugs.length).map(g=>g.slug),
      "Filtered search must preserve exact popularity-then-title order",
    );
    await page.locator(".search-head button").click();

    // 3. ja: dynamic Japanese CJK/Kana tag query when qualifying tags exist (preferring dakuten/handakuten kana labels).
    const jaTags=allLiveTags
      .filter(tag=>/[\u3040-\u30ff\u4e00-\u9fff]/.test(taxonomyLabel(tag,"ja")))
      .map(tag=>({
        tag,
        label:taxonomyLabel(tag,"ja"),
        count:gameCatalog.games.filter(g=>hasTag(g,tag)).length,
        hasDakuten:/[\u3099\u309a]/.test(taxonomyLabel(tag,"ja").normalize("NFD")),
      }))
      .sort((a,b)=>Number(b.hasDakuten)-Number(a.hasDakuten)||b.count-a.count||a.tag.localeCompare(b.tag,"en"));
    const jaTag=jaTags[0];
    if(jaTag){
      await page.goto(http("/ja/"),{waitUntil:"domcontentloaded"});
      await page.locator("astro-island:not([ssr]) .search-bar-button").click();
      await page.locator(".result-count").waitFor({state:"visible",timeout:20000});
      const jaInput=page.locator(".search-head input");
      await jaInput.fill(jaTag.label);
      await page.waitForFunction(()=>document.querySelectorAll('.search-results a[role="option"]').length>0,{timeout:10000});
      const jaTagCount=Number((await page.locator(".result-count").innerText()).match(/\d+/)[0]);
      assert(jaTagCount>=jaTag.count,`Expected at least ${jaTag.count} ja hits for ${jaTag.label}, got ${jaTagCount}`);
      await page.screenshot({path:join(images,"search-ja-tag.png"),fullPage:false});
      await page.locator(".search-head button").click();
    }
  });
  await check("Draft, short synopsis and NSFW/unknown classification follow direct-publication rules",async()=>{
    const collator = new Intl.Collator("en",{sensitivity:"base",numeric:true});
    const ordered = [...gameCatalog.games].sort((a,b)=>(b.popularity??-1)-(a.popularity??-1)||collator.compare(a.titleByLocale.en,b.titleByLocale.en)||a.slug.localeCompare(b.slug));
    for (const [state,label] of [[true,"Adult"],["unknown","Unrated"]]) {
      const game=gameCatalog.games.find((item)=>item.nsfw===state && item.indexable.en);
      assert(game,"Missing class sample for " + state);
      const index=ordered.findIndex((item)=>item.slug===game.slug);
      const pageNumber=Math.floor(index/36)+1;
      await page.goto(http(pageNumber===1?"/en/":"/en/page/"+pageNumber+"/"),{waitUntil:"domcontentloaded"});
      const card=page.locator('.game-card').filter({has:page.locator('a[href="/en/game/'+game.slug+'/"]')}).first();
      assert.equal(await card.count(),1);
      assert(await card.locator(".size-pill").filter({hasText:label}).count()>=1,"Wrong card classification for "+game.slug);
      await page.goto(http("/en/game/"+game.slug+"/"),{waitUntil:"domcontentloaded"});
      assert.equal(await page.locator('meta[name="robots"]').getAttribute('content'),"index,follow");
      assert.equal((await page.locator('.detail-tags .taxonomy-pill.caution').first().innerText()).trim(),label);
    }
    const short=gameCatalog.games
      .filter((game)=>game.indexable["zh-Hans"] && game.introductions["zh-Hans"].summary.length>0)
      .sort((a,b)=>a.introductions["zh-Hans"].summary.length-b.introductions["zh-Hans"].summary.length||a.slug.localeCompare(b.slug,"en"))[0]
      || gameCatalog.games.find((game)=>game.indexable["zh-Hans"]);
    assert(short,"Missing indexable zh-Hans sample");
    await page.goto(http("/zh-Hans/game/"+short.slug+"/"),{waitUntil:"domcontentloaded"});
    assert.equal(await page.locator('meta[name="robots"]').getAttribute('content'),"index,follow");
    assert((await page.locator('.detail-summary').first().innerText()).length>0);
    for(const game of gameCatalog.games.filter((g)=>!g.indexable.en)) {
      await page.goto(http("/en/game/"+game.slug+"/"),{waitUntil:"domcontentloaded"});
      assert.equal(await page.locator('meta[name="robots"]').getAttribute('content'),"noindex,follow");
    }
  });
  await check("English title is the universal tie breaker across all locale directories",async()=>{
    const collator=new Intl.Collator("en",{sensitivity:"base",numeric:true});
    const rank=(games)=>[...games].sort((a,b)=>(b.popularity??-1)-(a.popularity??-1)||
      collator.compare(a.titleByLocale.en,b.titleByLocale.en)||a.slug.localeCompare(b.slug,"en"));
    const tieBreakerRoutes=[
      ["home",null,(g)=>true],
      ...(sampleTag?[["tags",sampleTag,(g)=>g.genres.includes(sampleTag)||g.themes.includes(sampleTag)]]:[]),
      ["languages",sampleLanguage,(g)=>g.languages.includes(sampleLanguage)],
    ];
    for(const [kind,slug,filter] of tieBreakerRoutes){
      const expected=rank(gameCatalog.games.filter(filter)).map(g=>g.slug);
      for(const locale of ["en","zh-Hans","ja"]){
        for(const pageNumber of kind==="home"?[1,2]:[1]){
          const route=kind==="home"?
            (pageNumber===1?"/"+locale+"/":"/"+locale+"/page/"+pageNumber+"/"):
            "/"+locale+"/"+kind+"/"+slug+"/";
          await page.goto(http(route),{waitUntil:"domcontentloaded"});
          const actual=await page.locator(".game-card .game-title a").evaluateAll(
            (elements)=>elements.map(x=>x.getAttribute("href").split("/game/")[1].split("/")[0]));
          assert.deepEqual(actual,expected.slice((pageNumber-1)*36,pageNumber*36),"Different game order in "+route);
          const canonical="https://webrpg.org"+route;
          const xDefault=await page.locator('link[rel="alternate"][hreflang="x-default"]').getAttribute("href");
          assert.equal(xDefault,canonical.replace("/"+locale+"/","/en/"),"x-default must be English canonical");
          assert.equal(await page.locator('link[rel="canonical"]').getAttribute("href"),canonical);
        }
      }
    }
  });
  await check("Popularity determines work order, action buttons align at card bottoms, and NSFW facets navigate statically",async()=>{
    await page.goto(http("/zh-Hans/"),{waitUntil:"domcontentloaded"});
    const collator=new Intl.Collator("en",{sensitivity:"base",numeric:true});
    const ordered=[...gameCatalog.games].sort((a,b)=>(b.popularity??-1)-(a.popularity??-1)||collator.compare(a.titleByLocale.en,b.titleByLocale.en)||a.slug.localeCompare(b.slug,"en"));
    const links=await page.locator(".game-card .game-title a").evaluateAll(nodes=>nodes.map(el=>el.getAttribute("href")));
    assert.deepEqual(links,ordered.slice(0,36).map(game=>"/zh-Hans/game/"+game.slug+"/"),"Directory order must be popularity first");
    assert((await page.locator(".catalog-description").innerText()).includes("流行度"));
    assert.equal(await page.locator(".catalog-browse-button").count(),3);
    assert.equal(await page.locator("#catalog-browse-types").isChecked(),true);
    assert((await page.locator(".catalog-sort-summary").evaluate(el=>getComputedStyle(el).borderTopWidth))==="2px","Original separator must remain");
    assert(gameCatalog.games.every((game)=>game.popularity===null||(Number.isSafeInteger(game.popularity)&&game.popularity>=0)));
    const ratedVisible=ordered.slice(0,36).filter(game=>game.editorialRating!==null).length;
    assert.equal(await page.locator(".game-card .game-rating").count(),ratedVisible,"Editorial ratings remain optional display badges");
    const bottoms=await page.locator(".game-card").evaluateAll(cards=>cards.slice(0,4).map(card=>{
      const cr=card.getBoundingClientRect(),ar=card.querySelector(".game-actions").getBoundingClientRect();
      return {cardBottom:cr.bottom,actionBottom:ar.bottom,actionTop:ar.top};
    }));
    assert.equal(bottoms.length,4);
    assert(Math.max(...bottoms.map(x=>x.actionBottom))-Math.min(...bottoms.map(x=>x.actionBottom))<=2,
      "Action buttons must align with row bottom regardless of content length: "+JSON.stringify(bottoms));
    assert.equal(await page.locator(".catalog-intro-card h1").innerText(),"作品目录");
    const firstScoreCard=page.locator(".game-card").first();
    const buttonBounds=await firstScoreCard.locator(".game-actions .action-button").evaluateAll((els)=>els.map(el=>{
      const r=el.getBoundingClientRect();return {left:r.left,right:r.right,width:r.width};
    }));
    assert.equal(buttonBounds.length,2);
    assert(buttonBounds[0].right<buttonBounds[1].left);
    assert(Math.abs(buttonBounds[0].width-buttonBounds[1].width)<2);
    await page.locator('label[for="catalog-browse-age"]').click();
    assert(await page.locator('a[href="/zh-Hans/nsfw/adult/"]').first().isVisible());
    await page.locator('a[href="/zh-Hans/nsfw/adult/"]').first().click();
    await page.waitForLoadState("domcontentloaded");
    assert.equal(new URL(page.url()).pathname,"/zh-Hans/nsfw/adult/");
    await page.waitForFunction(()=>document.querySelectorAll(".game-card").length===36,{timeout:12000});
    assert.equal(await page.locator(".game-card").count(),36,"Adult first page should contain 36 games");
    assert.equal(await page.locator('meta[name="robots"]').getAttribute("content"),"noindex,follow");
    assert(await page.locator('.pager a[href="/zh-Hans/nsfw/adult/page/2/"]').count()>0);
    await page.locator('.pager a[href="/zh-Hans/nsfw/adult/page/2/"]').first().click();
    await page.waitForLoadState("domcontentloaded");
    assert.equal(new URL(page.url()).pathname,"/zh-Hans/nsfw/adult/page/2/");
    assert.equal(await page.locator(".game-card").count(),Math.min(36, gameCatalog.games.filter(g=>g.nsfw===true).length-36));
    await page.goto(http("/zh-Hans/nsfw/unknown/"),{waitUntil:"domcontentloaded"});
    assert.equal(await page.locator(".game-card").count(),Math.min(36,gameCatalog.games.filter(g=>g.nsfw==="unknown").length));
    await page.goto(http("/zh-Hans/game/" + sampleGame.slug + "/"),{waitUntil:"domcontentloaded"});
    const detail=page.locator(".detail-card");
    assert(await detail.locator("h1").isVisible());
    assert(await detail.locator(".detail-facts").isVisible());
    assert.equal(await detail.locator(".instance-actions .instance-source").count(),0);
    assert.equal(await detail.locator(".detail-versions").count(),1,"Playable versions section must remain visible");
    assert.equal(await detail.locator(".instance-card").count(),sampleGame.instances.length);
    assert.equal(await detail.locator(".detail-jump-link").count(),0,"Former redundant versions jump button must stay removed");
    assert.equal(await detail.locator(".detail-cover-home").getAttribute("href"),"/zh-Hans/");
    assert(await detail.locator(".detail-source-list a").count()>0);
    assert.equal(await detail.locator(".detail-hero-actions").count(),0,"No redundant Play button above the versions list");
    assert(await detail.locator("#versions .instance-play").count()>=1,"Each playable version keeps its own Play link");
    const homeAboveCover=await detail.locator(".detail-cover-column").evaluate(el=>{const a=el.querySelector(".detail-cover-home").getBoundingClientRect(),cover=el.querySelector(".detail-cover").getBoundingClientRect();return a.bottom<cover.top;});
    assert(homeAboveCover,"Home button must be above, never overlaying cover");
    if(hasSimilarGame(sampleGame)){
      assert(await page.locator(".detail-similar .game-card").count()>0);
    }else{
      assert.equal(await page.locator(".detail-similar .game-card").count(),0);
    }
  });
  await check("All genres and languages are exposed; multi-version cards jump to full version list",async()=>{
    await page.goto(http("/zh-Hans/"),{waitUntil:"domcontentloaded"});
    const allTags=new Set(gameCatalog.games.flatMap(g=>[...g.genres,...g.themes]));
    const allLanguages=new Set(gameCatalog.games.flatMap(g=>g.languages));
    assert.equal(await page.locator(".catalog-browse-panel--types .category-more").count(),0);
    assert.equal(await page.locator(".catalog-browse-panel--types .category-nav > a").count(),allTags.size+1);
    await page.locator('label[for="catalog-browse-languages"]').click();
    assert.equal(await page.locator(".catalog-browse-panel--languages .category-more").count(),0);
    assert.equal(await page.locator(".catalog-browse-panel--languages .category-nav > a").count(),allLanguages.size+1);
    assert.equal((await page.locator('.catalog-browse-panel--languages a[href="/zh-Hans/"]').innerText()).trim(),"全部语言");
    const collator=new Intl.Collator("en",{sensitivity:"base",numeric:true});
    const ordered=[...gameCatalog.games].sort((a,b)=>(b.popularity??-1)-(a.popularity??-1)||
      collator.compare(a.titleByLocale.en,b.titleByLocale.en)||a.slug.localeCompare(b.slug,"en"));
    const multi=ordered.find(g=>g.instances.length>1&&g.instances.some(i=>i.available===true&&!i.needsReview));
    assert(multi,"Latest source must include multi-version game");
    const idx=ordered.findIndex(g=>g.slug===multi.slug),number=Math.floor(idx/36)+1;
    await page.goto(http(number===1?"/zh-Hans/":"/zh-Hans/page/"+number+"/"),{waitUntil:"domcontentloaded"});
    const card=page.locator(".game-card").filter({has:page.locator('.game-title a[href="/zh-Hans/game/'+multi.slug+'/"]')}).first();
    assert.equal(await card.count(),1);
    const select=card.locator(".game-actions a").last();
    assert.equal((await select.innerText()).trim(),"选择版本");
    assert.equal(await select.getAttribute("href"),"/zh-Hans/game/"+multi.slug+"/#versions");
    await select.click();
    await page.waitForLoadState("domcontentloaded");
    assert.equal(new URL(page.url()).hash,"#versions");
    assert.equal(await page.locator("#versions .instance-card").count(),multi.instances.length);
    assert.equal(await page.locator("#versions h2").innerText(),"可游玩的版本");
    assert.equal(await page.locator(".detail-jump-link").count(),0);
    assert(await page.locator("#versions .instance-play").count()>0);
    assert(await page.locator(".detail-cover-home").evaluate(el=>el.getBoundingClientRect().bottom <
      document.querySelector(".detail-cover").getBoundingClientRect().top));
    const suggestedLinks=await page.locator(".detail-similar .game-card .game-title a").evaluateAll(nodes=>nodes.map(el=>el.getAttribute("href")));
    for(const href of suggestedLinks){
      const recommended=gameCatalog.games.find(g=>href==="/zh-Hans/game/"+g.slug+"/");
      assert(recommended&&recommended.slug!==multi.slug&&recommended.nsfw===multi.nsfw);
      assert([...multi.genres,...multi.themes].some(t=>recommended.genres.includes(t)||recommended.themes.includes(t)));
    }
    const multiLinkGame=orderedCatalog.find((g)=>{
      const sourceUrls=new Set(g.instances.map((i)=>i.sourceRepoUrl).filter(Boolean));
      return sourceUrls.size>0 && g.externalLinks.some((link)=>!sourceUrls.has(link.url));
    });
    if(multiLinkGame){
      await page.goto(http("/zh-Hans/game/"+multiLinkGame.slug+"/"),{waitUntil:"domcontentloaded"});
      assert(await page.locator(".detail-source-list a").count()>0);
      assert(await page.locator(".detail-external-list a").count()>0);
      const sources=await page.locator(".detail-source-list a").evaluateAll(nodes=>nodes.map(el=>el.getAttribute("href")));
      const extras=await page.locator(".detail-external-list a").evaluateAll(nodes=>nodes.map(el=>el.getAttribute("href")));
      assert(extras.every(url=>!sources.includes(url)),"Source and related external links must not duplicate");
    }
  });
  await check("Pager controls align with page numbers; only version cards offer Play",async()=>{
    for(const width of [1440,390,320]){
      await page.setViewportSize({width,height:900});
      await page.goto(http("/zh-Hans/page/6/"),{waitUntil:"domcontentloaded"});
      const pager=await page.locator(".pager").evaluate(el=>{
        const prev=el.querySelector('a[rel="prev"]'), next=el.querySelector('a[rel="next"]');
        const pageNumber=el.querySelector(".pager-number");
        const arrows=[...el.querySelectorAll(".pager-control span")].map(s=>({
          border:getComputedStyle(s).borderTopWidth,
          padding:getComputedStyle(s).padding,
          bg:getComputedStyle(s).backgroundColor,
        }));
        return {
          prev:prev?.getAttribute("href"), next:next?.getAttribute("href"),
          controls:[prev,next].map(a=>Math.round(a.getBoundingClientRect().height)),
          controlTops:[prev,next].map(a=>Math.round(a.getBoundingClientRect().top)),
          pagesBottom:Math.round(el.querySelector(".pager-pages").getBoundingClientRect().bottom),
          pageHeight:Math.round(pageNumber.getBoundingClientRect().height),
          arrows, pageCount:el.querySelectorAll(".pager-number").length,
          scrollable:el.querySelector(".pager-pages").scrollWidth>el.querySelector(".pager-pages").clientWidth,
          overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth,
        };
      });
      assert.equal(pager.prev,"/zh-Hans/page/5/");
      assert.equal(pager.next,"/zh-Hans/page/7/");
      assert(pager.controls.every(height=>height===pager.pageHeight),"Controls must match page-number height: "+JSON.stringify(pager));
      assert(pager.arrows.every(s=>s.border==="0px" && s.padding==="0px" && s.bg.includes("0, 0, 0, 0")),"Arrows must not render nested Pixelact buttons");
      assert(pager.pageCount>=9,"Keep the larger page-number window");
      assert(pager.overflow<=1,"Pagination must not overflow");
      assert(Math.abs(pager.controlTops[0]-pager.controlTops[1])<=1,"Previous/next must share one row");
      if(width<=390){
        assert(pager.scrollable,"Mobile page numbers should scroll horizontally instead of wrapping into extra rows");
        assert(pager.controlTops[0]>=pager.pagesBottom,"Mobile arrows should sit below the page-number strip");
      }
      const multi=gameCatalog.games.find(g=>g.instances.length>1&&g.instances.some(i=>i.available===true&&!i.needsReview));
      assert(multi);
      await page.goto(http("/zh-Hans/game/"+multi.slug+"/"),{waitUntil:"domcontentloaded"});
      assert.equal(await page.locator(".detail-hero-actions,.detail-play-link").count(),0,"No redundant hero Play button");
      assert.equal(await page.locator("#versions .instance-card").count(),multi.instances.length,"Keep every playable-version card");
      assert(await page.locator("#versions .instance-play").count()>0,"Each available version must retain Play");
    }
  });
  await check("Mobile 320/390px pages avoid horizontal overflow and keep readable nav",async()=>{
    for(const width of [320,390]){
      await page.setViewportSize({width,height:740});
      for(const path of ["/en/","/zh-Hans/game/" + sampleGame.slug + "/"]){
        await page.goto(http(path),{waitUntil:"domcontentloaded"});
        const dim=await page.evaluate(()=>({scrollWidth:document.documentElement.scrollWidth,innerWidth:window.innerWidth}));
        assert(dim.scrollWidth<=dim.innerWidth+1,JSON.stringify({width,path,...dim}));
        assert(await page.locator("nav.language-switch").isVisible());
        assert(await page.locator("main h1").isVisible());
        if(width===390&&path==="/en/") {
          const firstCardTop = await page.locator(".game-card").first().evaluate((element)=>element.getBoundingClientRect().top);
          // The user explicitly wants every genre rendered in the open panel, even if it pushes cards below the fold.
          assert(firstCardTop > 0 && firstCardTop < 1100,"All expanded genre controls should remain compact and reachable: "+firstCardTop);
          await page.screenshot({path:join(images,"mobile-en-390.png"),fullPage:false});
        }
        if(width===320&&path==="/zh-Hans/game/" + sampleGame.slug + "/") await page.screenshot({path:join(images,"mobile-detail-320.png"),fullPage:false});
      }
    }
  });
  await check("No-JavaScript catalog, page link, language switch, game detail and original game URL",async()=>{
    const nojs=await browser.newContext({javaScriptEnabled:false,viewport:{width:390,height:760}});
    const p=await nojs.newPage();
    let res=await p.goto(http("/en/"),{waitUntil:"domcontentloaded"});
    assert.equal(res.status(),200);
    assert(await p.locator('.game-card a[href^="/en/game/"]').count()>=36);
    assert(await p.locator('.pager a[href="/en/page/2/"]').count()>0);
    if(sampleTag){
      assert(await p.locator('a[href="/en/tags/'+sampleTag+'/"]').first().isVisible());
    }else{
      assert(await p.locator('.catalog-browse-panel--types a[href="/en/"]').first().isVisible());
    }
    await p.locator('label[for="catalog-browse-languages"]').click();
    assert(await p.locator('a[href="/en/languages/'+sampleLanguage+'/"]').first().isVisible());
    await p.locator('label[for="catalog-browse-age"]').click();
    assert(await p.locator('a[href="/en/nsfw/adult/"]').first().isVisible());
    await p.locator('.language-switch a[href="/ja/"]').click();
    assert.equal(new URL(p.url()).pathname,"/ja/");
    res=await p.goto(http("/en/game/" + sampleGame.slug + "/"),{waitUntil:"domcontentloaded"});
    assert.equal(res.status(),200);
    assert(await p.locator(".instance-card a[href]").evaluateAll((nodes, url) => nodes.some((element) => element.getAttribute("href") === url), sampleRunUrl));
    await nojs.close();
  });
  await ctx.close();
  await check("Language recommendation follows navigator.languages, dismisses session and respects manual language",async()=>{
    const ja=await browser.newContext({viewport:{width:390,height:760},locale:"ja-JP"});
    const p=await ja.newPage();
    await p.goto(http("/en/game/" + sampleGame.slug + "/"),{waitUntil:"domcontentloaded"});
    const suggest=p.locator(".language-suggestion");
    await suggest.waitFor({state:"visible",timeout:20000});
    assert.equal(await suggest.locator("a").getAttribute("href"),"/ja/game/" + sampleGame.slug + "/");
    await p.screenshot({path:join(images,"mobile-language-suggestion.png"),fullPage:false});
    await suggest.locator("button").first().click();
    await p.goto(http("/en/"),{waitUntil:"domcontentloaded"});
    assert.equal(await p.locator(".language-suggestion").count(),0);
    await p.locator('.language-switch a[data-webrpg-language="ja"]').click();
    assert.equal(new URL(p.url()).pathname,"/ja/");
    await p.goto(http("/en/"),{waitUntil:"domcontentloaded"});
    assert.equal(await p.locator(".language-suggestion").count(),0);
    await ja.close();
  });
  await check("Permanent decline persists between pages and tabs",async()=>{
    const ja=await browser.newContext({locale:"ja-JP"});
    const p=await ja.newPage();
    await p.goto(http("/en/"),{waitUntil:"domcontentloaded"});
    await p.locator(".language-suggestion").waitFor({state:"visible",timeout:20000});
    await p.locator(".language-suggestion button").last().click();
    const other=await ja.newPage();
    await other.goto(http("/en/"),{waitUntil:"domcontentloaded"});
    await other.waitForTimeout(700);
    assert.equal(await other.locator(".language-suggestion").count(),0);
    await ja.close();
  });
  await check("No actual application-level JS page exceptions",async()=>{
    assert.equal(errors.length,0,errors.join("; "));
  });
} finally { await browser.close(); preview?.kill(); }
console.log(JSON.stringify({tests,failed:failures.length,screenshots:images,failures},null,2));
if (failures.length) process.exitCode=1;
