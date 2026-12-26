import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CARD_COVER_SIZES, DETAIL_COVER_SIZES, CARD_COVER_WIDTHS, DETAIL_COVER_WIDTHS,
  optimizedCoverUrl, coverSrcSet,
} from "../src/lib/cover-image.ts";

const fork = "https://webrpg.org/Creator-SampleGame/cover.png";
const hosted = "https://webrpg.org/images/sample-game.jpg";

test("static WebRPG cover URLs generate stable, width-specific image-proxy paths", () => {
  assert.equal(optimizedCoverUrl(fork, 384),
    "https://i.ravelloh.com/webrpg.org/Creator-SampleGame/cover.png?w=384");
  assert.equal(optimizedCoverUrl(hosted, 640),
    "https://i.ravelloh.com/webrpg.org/images/sample-game.jpg?w=640");
  assert.equal(coverSrcSet(fork, CARD_COVER_WIDTHS)?.split(", ").length, CARD_COVER_WIDTHS.length);
  assert.equal(coverSrcSet(hosted, DETAIL_COVER_WIDTHS)?.split(", ").length, DETAIL_COVER_WIDTHS.length);
  assert.deepEqual(CARD_COVER_WIDTHS, [384, 640, 1080]);
  assert.deepEqual(DETAIL_COVER_WIDTHS, [640, 1080]);
  assert.match(CARD_COVER_SIZES, /vw/);
  assert.match(DETAIL_COVER_SIZES, /500px/);
});

test("unsupported/malformed sources never become an open image proxy", () => {
  for (const url of [
    "https://example.com/image.jpg",
    "https://cdn.example.org/covers/external-game.webp",
    "http://webrpg.org/images/foo.jpg",
    "https://webrpg.org/api/collect",
    "https://webrpg.org/images/foo.svg",
    "https://webrpg.org/images/foo.jpg?version=1",
    "https://webrpg.org/admin/cover.png",
    "https://webrpg.org/project/index.html",
    "not a url",
  ]) {
    assert.equal(optimizedCoverUrl(url, 384), url);
    assert.equal(coverSrcSet(url, CARD_COVER_WIDTHS), undefined);
  }
  assert.equal(optimizedCoverUrl(fork, 999), fork, "Width must be a supported transform");
});

test("regression: external HTTPS cover URLs pass through unchanged for card and detail widths", () => {
  const externalCover = "https://cdn.example.org/games/external-cover.png";
  for (const width of [...CARD_COVER_WIDTHS, ...DETAIL_COVER_WIDTHS]) {
    assert.equal(optimizedCoverUrl(externalCover, width), externalCover);
  }
  assert.equal(coverSrcSet(externalCover, CARD_COVER_WIDTHS), undefined);
  assert.equal(coverSrcSet(externalCover, DETAIL_COVER_WIDTHS), undefined);
});

test("sourced covers optimize WebRPG paths and pass external HTTPS covers through unchanged", () => {
  const catalog = JSON.parse(readFileSync(new URL("../.cache/catalog.json", import.meta.url), "utf8"));
  const covers = catalog.games.filter((game) => game.coverUrl);
  const webrpgCovers = covers.filter((game) => game.coverUrl.startsWith("https://webrpg.org/"));
  assert(webrpgCovers.length > 0);
  for (const game of covers) {
    if (game.coverUrl.startsWith("https://webrpg.org/")) {
      const urls = coverSrcSet(game.coverUrl, CARD_COVER_WIDTHS);
      assert(urls?.includes("i.ravelloh.com/webrpg.org/"), game.slug);
    } else {
      assert(game.coverUrl.startsWith("https://"), game.slug);
      assert.equal(optimizedCoverUrl(game.coverUrl, CARD_COVER_WIDTHS[0]), game.coverUrl, game.slug);
      assert.equal(coverSrcSet(game.coverUrl, CARD_COVER_WIDTHS), undefined, game.slug);
    }
  }
});
