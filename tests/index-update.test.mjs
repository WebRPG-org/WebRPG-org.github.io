import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shouldBuildSnapshot, shouldPublishBuild, fetchPublishedManifest } from "../scripts/check-index-update.mjs";
import { PIN_FILE, readPinnedIndexRef, resolveIndexRef } from "../scripts/fetch-index.mjs";
const frontend="a".repeat(40);
const source="b".repeat(40);
const next="c".repeat(40);
const catalogHash="d".repeat(64);
const routesHash="e".repeat(64);
const published={frontendCommit:frontend,indexCommit:source,catalogHash,routesHash};
const built={...published,indexCommit:next};

test("F11 skips build only for unchanged frontend and source revisions",()=>{
  assert.equal(shouldBuildSnapshot({sourceCommit:source,frontendCommit:frontend,published}),false);
  assert.equal(shouldBuildSnapshot({sourceCommit:next,frontendCommit:frontend,published}),true);
  assert.equal(shouldBuildSnapshot({sourceCommit:source,frontendCommit:next,published}),true);
  assert.equal(shouldBuildSnapshot({sourceCommit:source,frontendCommit:frontend,published:null}),true);
});

test("F11 compares meaningful HTML inputs, not noisy upstream SHA/timestamp changes",()=>{
  assert.equal(shouldPublishBuild({built,published}),false);
  assert.equal(shouldPublishBuild({built:{...built,catalogHash:"f".repeat(64)},published}),true);
  assert.equal(shouldPublishBuild({built:{...built,routesHash:"f".repeat(64)},published}),true);
  assert.equal(shouldPublishBuild({built:{...built,frontendCommit:next},published}),true);
  assert.equal(shouldPublishBuild({built,published:null}),true);
  assert.throws(()=>shouldPublishBuild({built:{...built,catalogHash:"invalid"},published}),/Invalid/);
});

test("F11 manifest fetch handles deployed 404 by validating rather than assuming no changes",async()=>{
  const miss=await fetchPublishedManifest(async()=>({ok:false,status:404,headers:{get:()=>null}}));
  assert.equal(miss,null);
  const bad=await fetchPublishedManifest(async()=>({
    ok:true,headers:{get:()=>null},arrayBuffer:async()=>Buffer.from("not JSON"),
  }));
  assert.equal(bad,null);
});
test("F11 manifest fetch checks structured HTTPS JSON without redirect",async()=>{
  let checked=false;
  const actual=await fetchPublishedManifest(async(url,options)=>{
    assert(url.startsWith("https://webrpg.org/build-manifest.json?poll="));
    assert.equal(options.redirect,"error");
    checked=true;
    return {ok:true,headers:{get:()=>null},
      arrayBuffer:async()=>Buffer.from(JSON.stringify(published))};
  });
  assert(checked);
  assert.equal(actual.catalogHash,catalogHash);
});

test("resolveIndexRef defaults to index-ref.pin, honors explicit SHAs, and supports INDEX_REF=latest",()=>{
  const pinned=readPinnedIndexRef();
  assert.match(pinned,/^[0-9a-f]{40}$/);
  assert.equal(resolveIndexRef({envRef:""}),pinned);
  assert.equal(resolveIndexRef({envRef:null}),pinned);
  assert.equal(resolveIndexRef({envRef:source.toUpperCase()}),source);
  let liveLookups=0;
  assert.equal(resolveIndexRef({envRef:"latest",lookupLive:()=>{liveLookups++;return next;}}),next);
  assert.equal(liveLookups,1);
  assert.throws(()=>resolveIndexRef({envRef:"not-a-sha"}),/40-character commit SHA/);
  const dir=mkdtempSync(join(tmpdir(),"webrpg-pin-"));
  try {
    writeFileSync(join(dir,PIN_FILE),next.toUpperCase()+"\n");
    assert.equal(resolveIndexRef({envRef:"",cwd:dir}),next);
    writeFileSync(join(dir,PIN_FILE),"invalid\n");
    assert.throws(()=>readPinnedIndexRef(dir),/40-character commit SHA/);
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
});

function extractDeployResolveScript() {
  const workflow = readFileSync(join(process.cwd(), ".github/workflows/deploy.yml"), "utf8");
  const match = workflow.match(/id:\s*resolve_index_ref[\s\S]*?run:\s*\|\n((?: {10}.*\n)+)/);
  assert(match, "deploy.yml must define resolve_index_ref bash step");
  return match[1].replace(/^ {10}/gm, "");
}

function runDeployResolveBoundary({
  candidate = "",
  lsRemoteOutput = `${next}\trefs/heads/main\n`,
  lsRemoteExit = 0,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "webrpg-deploy-boundary-"));
  try {
    const stubGit = join(dir, "git");
    const logFile = join(dir, "git-calls.log");
    const responseFile = join(dir, "ls-remote-output.txt");
    const outputFile = join(dir, "github-output.txt");
    writeFileSync(outputFile, "");
    writeFileSync(responseFile, lsRemoteOutput);
    writeFileSync(
      stubGit,
      [
        "#!/usr/bin/env bash",
        "printf '%s\\n' \"$*\" >> " + JSON.stringify(logFile),
        "cat " + JSON.stringify(responseFile),
        `exit ${lsRemoteExit}`,
        "",
      ].join("\n"),
    );
    chmodSync(stubGit, 0o755);

    const script = extractDeployResolveScript();
    const result = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH || ""}`,
        CANDIDATE_INDEX_REF: candidate,
        GITHUB_OUTPUT: outputFile,
      },
    });
    const output = readFileSync(outputFile, "utf8").trim();
    let gitCalls = [];
    try {
      gitCalls = readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
    } catch {
      gitCalls = [];
    }
    return { ...result, output, gitCalls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Mirrors pre-pin scripts/fetch-index.mjs: accepts empty or exact 40-char SHA only.
function legacyResolveIndexRef(envRef) {
  const explicit = typeof envRef === "string" ? envRef.trim() : "";
  const sha = explicit || next;
  if (!/^[0-9a-f]{40}$/i.test(sha)) {
    throw new Error("INDEX_REF must resolve to an exact 40-character commit SHA");
  }
  return sha.toLowerCase();
}

test("deploy.yml resolves live index main to an immutable SHA at workflow boundary for old and current frontends", () => {
  const deployYml = readFileSync(join(process.cwd(), ".github/workflows/deploy.yml"), "utf8");
  const ciYml = readFileSync(join(process.cwd(), ".github/workflows/ci.yml"), "utf8");

  assert(!deployYml.includes("'latest'"), "deploy.yml must never pass literal 'latest' to checkout scripts");
  assert(
    deployYml.includes("CANDIDATE_INDEX_REF: ${{ inputs.index_ref || github.event.client_payload.index_ref || steps.index_poll.outputs.index_sha || '' }}"),
    "deploy.yml must preserve explicit SHA and scheduled/polled input precedence",
  );
  assert(
    deployYml.includes("INDEX_REF: ${{ steps.resolve_index_ref.outputs.index_sha }}"),
    "deploy.yml must pass resolved immutable SHA output to npm run ci",
  );
  assert(ciYml.includes("index-ref.pin"), "ci.yml must keep PR CI pinned to index-ref.pin by default");

  // Reproduces the rollback failure if literal 'latest' were ever passed to older fetch-index.mjs.
  assert.throws(() => legacyResolveIndexRef("latest"), /40-character commit SHA/);

  // 1. Omitted index_ref (push to main or manual rollback with old frontend_ref only):
  //    resolves live refs/heads/main to a validated lowercase 40-char SHA accepted by both old and current frontends.
  const liveRun = runDeployResolveBoundary({ candidate: "", lsRemoteOutput: `${next.toUpperCase()}\trefs/heads/main\n` });
  assert.equal(liveRun.status, 0, liveRun.stderr);
  assert.equal(liveRun.output, `index_sha=${next}`);
  assert.equal(liveRun.gitCalls.length, 1);
  assert.equal(liveRun.gitCalls[0], "ls-remote --exit-code https://github.com/WebRPG-org/index.git refs/heads/main");
  const resolvedLiveSha = liveRun.output.replace(/^index_sha=/, "");
  assert.equal(legacyResolveIndexRef(resolvedLiveSha), next);
  assert.equal(resolveIndexRef({ envRef: resolvedLiveSha }), next);

  // 2. Explicit 40-char SHA (or scheduled/polled index_sha): preserved without calling git ls-remote.
  const explicitRun = runDeployResolveBoundary({ candidate: `  ${source.toUpperCase()}  ` });
  assert.equal(explicitRun.status, 0, explicitRun.stderr);
  assert.equal(explicitRun.output, `index_sha=${source}`);
  assert.equal(explicitRun.gitCalls.length, 0);
  const resolvedExplicitSha = explicitRun.output.replace(/^index_sha=/, "");
  assert.equal(legacyResolveIndexRef(resolvedExplicitSha), source);
  assert.equal(resolveIndexRef({ envRef: resolvedExplicitSha }), source);

  // 3. Invalid candidate values (including literal 'latest' or embedded whitespace) fail at workflow boundary.
  for (const invalid of ["latest", "main", "not-a-sha", `${source.slice(0, 20)} ${source.slice(20)}`]) {
    const badRun = runDeployResolveBoundary({ candidate: invalid });
    assert.notEqual(badRun.status, 0, `Expected failure for invalid candidate ${invalid}`);
    assert.equal(badRun.output, "");
    assert.equal(badRun.gitCalls.length, 0);
  }

  // 4. Malformed git ls-remote responses fail closed at workflow boundary.
  const wrongRefRun = runDeployResolveBoundary({ candidate: "", lsRemoteOutput: `${next}\trefs/heads/other\n` });
  assert.notEqual(wrongRefRun.status, 0);
  assert.equal(wrongRefRun.output, "");

  const multiLineRun = runDeployResolveBoundary({
    candidate: "",
    lsRemoteOutput: `${next}\trefs/heads/main\n${source}\trefs/heads/main\n`,
  });
  assert.notEqual(multiLineRun.status, 0);
  assert.equal(multiLineRun.output, "");

  const badShaRun = runDeployResolveBoundary({ candidate: "", lsRemoteOutput: "not-a-sha\trefs/heads/main\n" });
  assert.notEqual(badShaRun.status, 0);
  assert.equal(badShaRun.output, "");
});
