// Tests for Deep Dive v1.3.1 T3:
// - paper-download.ts: finalUrl, allowWebSnapshot: false, maxBytes, downloadPublicTableFile
// - search-log.ts: v2-search-state.json outside project.json, URL/DOI blocking, 50-attempt cap, gap lookup
// - source-fetch.ts: accession extraction, PDF/table download+validation+staging, safe promote & remove
// - agent-programs: webAccess flag & hot-spare sessionKey isolation across Claude Code, Codex, Antigravity, FakeAgentProgram

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { AntigravityConnection, createAntigravitySettings } from "../../src/agent-programs/antigravity.ts";
import { ClaudeCodeConnection } from "../../src/agent-programs/claude-code.ts";
import { CodexConnection } from "../../src/agent-programs/codex.ts";
import { LocalFakeV2AgentProgram } from "../../src/agent-programs/app-agent-program.ts";
import {
  DEFAULT_PAPER_DOWNLOAD,
  downloadPublicTableFile,
  downloadSuggestedPaper,
} from "../../src/server/paper-download.ts";
import { defaultUserDataParent } from "../../src/server/platform.ts";
import {
  addBlockedSource,
  hasAttemptedSearchGap,
  isSourceBlocked,
  MAX_SEARCH_ATTEMPTS,
  normalizeDoi,
  normalizeSourceUrl,
  readSearchState,
  recordSearchAttempt,
  SEARCH_STATE_REL_PATH,
  setAllowWebSearch,
} from "../../src/v2/search-log.ts";
import type { V2SourceInfo } from "../../src/v2/api-types.ts";
import {
  downloadAndStageFetchedSource,
  extractDatasetAccessions,
  extractPublicAccessions,
  FETCHED_SOURCES_SUBDIR,
  type FetchSessionBudget,
  filterRecommendationsAgainstLocalSources,
  MAX_FETCH_SESSION_BYTES,
  promoteFetchedSourceToProject,
  removeProjectSourceFile,
} from "../../src/v2/source-fetch.ts";
import { createProjectFolder } from "../../src/v2/store.ts";
import type { RecommendedSourceRecord } from "../../src/v2/types.ts";

const STAND_IN_CLAUDE = fileURLToPath(new URL("../stand-in-claude.ts", import.meta.url));
const STAND_IN_CODEX = fileURLToPath(new URL("../stand-in-codex.ts", import.meta.url));
const STAND_IN_ANTIGRAVITY = fileURLToPath(new URL("../stand-in-antigravity.ts", import.meta.url));

async function createPdfBuffer(pagesText: string[]): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const text of pagesText) {
    const page = pdf.addPage([612, 792]);
    const lines = text.split("\n");
    let y = 740;
    for (const line of lines) {
      page.drawText(line, { x: 50, y, size: 11, font });
      y -= 16;
    }
  }
  return Buffer.from(await pdf.save());
}

async function waitForSpares(folder: string, expectedCount: number): Promise<{ pid: number; args: string[] }[]> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      const raw = await readFile(path.join(folder, "stand-in-spares.jsonl"), "utf8");
      const rows = raw
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { pid: number; args: string[] });
      if (rows.length >= expectedCount) return rows;
    } catch {
      // Not written yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${expectedCount} hot-spare entries in ${folder}`);
}

describe("paper-download.ts v1.3.1 extensions", () => {
  let serverOrigin = "";
  let closeServer: () => Promise<void>;
  let routeHandler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
    res.writeHead(404);
    res.end();
  };
  let samplePdf: Buffer;

  before(async () => {
    samplePdf = await createPdfBuffer([
      "Chromatin Accessibility Dynamics in Yeast Stress Response\nDOI: 10.1038/s41586-025-99999-1\nWe measured chromatin accessibility across nutrient shifts.",
      "Methods and Data Availability\nSequencing data are deposited under GSE98765 and PRJNA654321.",
    ]);
    const server = createServer((req, res) => routeHandler(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address() as AddressInfo;
    serverOrigin = `http://127.0.0.1:${address.port}`;
    closeServer = () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  after(async () => {
    await closeServer();
  });

  test("downloadSuggestedPaper returns finalUrl across direct PDF, redirects, citation_pdf_url, and web snapshots, and enforces allowWebSnapshot: false and maxBytes", async () => {
    routeHandler = (req, res) => {
      if (req.url === "/redirect-paper") {
        res.writeHead(302, { Location: "/files/final-paper.pdf" });
        res.end();
      } else if (req.url === "/files/final-paper.pdf") {
        res.writeHead(200, { "Content-Type": "application/pdf" });
        res.end(samplePdf);
      } else if (req.url === "/landing-with-pdf") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<html><head><title>Paper Landing</title><meta name="citation_pdf_url" content="/files/final-paper.pdf"></head><body><main><p>${"Readable article overview text. ".repeat(15)}</p></main></body></html>`,
        );
      } else if (req.url === "/html-only") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<html><head><title>HTML Only Page</title></head><body><main><p>${"Detailed scientific protocol without any PDF link attached. ".repeat(12)}</p></main></body></html>`,
        );
      } else if (req.url === "/plain-only") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Substantial plain text notes covering experimental protocols and sample metadata for assay replication across multiple labs.");
      } else {
        res.writeHead(404);
        res.end();
      }
    };

    const opts = { ...DEFAULT_PAPER_DOWNLOAD, allowPrivateAddresses: true };

    const redirected = await downloadSuggestedPaper(`${serverOrigin}/redirect-paper`, "paper", new AbortController().signal, opts, {
      allowWebSnapshot: false,
    });
    assert.equal(redirected.ok, true);
    assert.equal(redirected.sourceKind, "pdf");
    assert.equal(redirected.finalUrl, `${serverOrigin}/files/final-paper.pdf`);

    const discovered = await downloadSuggestedPaper(`${serverOrigin}/landing-with-pdf`, "paper", new AbortController().signal, opts, {
      allowWebSnapshot: false,
    });
    assert.equal(discovered.ok, true);
    assert.equal(discovered.sourceKind, "pdf");
    assert.equal(discovered.finalUrl, `${serverOrigin}/files/final-paper.pdf`);

    // Default v1 behavior (omitted allowWebSnapshot) still saves readable HTML snapshot + reports finalUrl.
    const v1Html = await downloadSuggestedPaper(`${serverOrigin}/html-only`, "paper", new AbortController().signal, opts);
    assert.equal(v1Html.ok, true);
    assert.equal(v1Html.sourceKind, "web-snapshot");
    assert.equal(v1Html.finalUrl, `${serverOrigin}/html-only`);

    // v2 PDF-only mode (allowWebSnapshot: false) NEVER saves HTML or plain text snapshots.
    const pdfOnlyHtml = await downloadSuggestedPaper(`${serverOrigin}/html-only`, "paper", new AbortController().signal, opts, {
      allowWebSnapshot: false,
    });
    assert.equal(pdfOnlyHtml.ok, false);
    assert.match(pdfOnlyHtml.reason, /no downloadable PDF/i);
    assert.equal(pdfOnlyHtml.canSaveWebSnapshot, undefined);

    const pdfOnlyText = await downloadSuggestedPaper(`${serverOrigin}/plain-only`, "paper", new AbortController().signal, opts, {
      allowWebSnapshot: false,
    });
    assert.equal(pdfOnlyText.ok, false);
    assert.match(pdfOnlyText.reason, /no downloadable PDF/i);
    assert.equal(pdfOnlyText.canSaveWebSnapshot, undefined);

    // maxBytes cap is enforced.
    const tooLarge = await downloadSuggestedPaper(
      `${serverOrigin}/files/final-paper.pdf`,
      "paper",
      new AbortController().signal,
      opts,
      { allowWebSnapshot: false, maxBytes: 128 },
    );
    assert.equal(tooLarge.ok, false);
    assert.match(tooLarge.reason, /too large/i);
  });

  test("downloadPublicTableFile downloads CSV/TSV with redirects, enforces SSRF/size limits, and rejects HTML/ZIP/XLSX/GZ/PDF/binary", async () => {
    routeHandler = (req, res) => {
      if (req.url === "/redirect-csv") {
        res.writeHead(302, { Location: "/data/measurements.csv" });
        res.end();
      } else if (req.url === "/data/measurements.csv") {
        res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8" });
        res.end("sample_id,group,value\ns1,ctrl,1.2\ns2,trt,2.4\n");
      } else if (req.url === "/data/counts.tsv") {
        res.writeHead(200, { "Content-Type": "text/tab-separated-values; charset=utf-8" });
        res.end("gene\tctrl\ttrt\nACT1\t100\t120\nGAL1\t5\t250\n");
      } else if (req.url === "/data/plain-tab") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("id\tscore\ta\t10\nb\t20\n");
      } else if (req.url === "/bad/page.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body>Login required</body></html>");
      } else if (req.url === "/bad/html-disguised-csv") {
        res.writeHead(200, { "Content-Type": "text/csv" });
        res.end("<html><head><title>Error</title></head><body>Not Found</body></html>");
      } else if (req.url === "/bad/workbook.xlsx") {
        res.writeHead(200, {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        });
        res.end(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]));
      } else if (req.url === "/bad/archive.zip") {
        res.writeHead(200, { "Content-Type": "application/zip" });
        res.end(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x0a, 0x00, 0x00, 0x00]));
      } else if (req.url === "/bad/table.csv.gz") {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]));
      } else if (req.url === "/bad/paper.pdf") {
        res.writeHead(200, { "Content-Type": "application/pdf" });
        res.end(samplePdf);
      } else if (req.url === "/bad/nul.csv") {
        res.writeHead(200, { "Content-Type": "text/csv" });
        res.end(Buffer.from("a,b\n1,\x002\n", "latin1"));
      } else if (req.url === "/bad/meta-filename") {
        res.writeHead(200, {
          "Content-Type": "text/csv",
          "Content-Disposition": 'attachment; filename="../$(whoami);clean_table.csv"',
        });
        res.end("a,b\n1,2\n");
      } else if (req.url === "/loop") {
        res.writeHead(302, { Location: "/loop" });
        res.end();
      } else {
        res.writeHead(404);
        res.end();
      }
    };

    // SSRF default blocks loopback when allowPrivateAddresses is omitted.
    const ssrfBlocked = await downloadPublicTableFile(`${serverOrigin}/data/measurements.csv`);
    assert.equal(ssrfBlocked.ok, false);
    assert.match(ssrfBlocked.message, /blocked local or private address/i);

    // DNS rebinding / private IP via lookupHost is also blocked.
    const dnsBlocked = await downloadPublicTableFile("http://public.example.org/data.csv", {
      lookupHost: async () => [{ address: "10.0.0.5" }],
    });
    assert.equal(dnsBlocked.ok, false);
    assert.match(dnsBlocked.message, /blocked local or private address/i);

    const csv = await downloadPublicTableFile(`${serverOrigin}/redirect-csv`, { allowPrivateAddresses: true });
    assert.equal(csv.ok, true);
    assert.equal(csv.format, "csv");
    assert.equal(csv.fileName, "measurements.csv");
    assert.equal(csv.finalUrl, `${serverOrigin}/data/measurements.csv`);
    assert.match(csv.bytes.toString("utf8"), /sample_id,group,value/);

    const tsv = await downloadPublicTableFile(`${serverOrigin}/data/counts.tsv`, { allowPrivateAddresses: true });
    assert.equal(tsv.ok, true);
    assert.equal(tsv.format, "tsv");
    assert.equal(tsv.fileName, "counts.tsv");

    const inferredTsv = await downloadPublicTableFile(`${serverOrigin}/data/plain-tab`, { allowPrivateAddresses: true });
    assert.equal(inferredTsv.ok, true);
    assert.equal(inferredTsv.format, "tsv");
    assert.equal(inferredTsv.fileName, "plain-tab.tsv");

    const sanitized = await downloadPublicTableFile(`${serverOrigin}/bad/meta-filename`, { allowPrivateAddresses: true });
    assert.equal(sanitized.ok, true);
    assert.ok(!sanitized.fileName.includes(".."));
    assert.ok(!sanitized.fileName.includes("$"));
    assert.ok(sanitized.fileName.endsWith(".csv"));

    const tooBig = await downloadPublicTableFile(`${serverOrigin}/data/measurements.csv`, {
      allowPrivateAddresses: true,
      maxBytes: 10,
    });
    assert.equal(tooBig.ok, false);
    assert.match(tooBig.message, /too large/i);

    const loopRes = await downloadPublicTableFile(`${serverOrigin}/loop`, { allowPrivateAddresses: true });
    assert.equal(loopRes.ok, false);
    assert.match(loopRes.message, /redirected too many times/i);

    const expectedRejects: Array<[string, string]> = [
      ["/bad/page.html", "html"],
      ["/bad/html-disguised-csv", "html"],
      ["/bad/workbook.xlsx", "xlsx"],
      ["/bad/archive.zip", "zip"],
      ["/bad/table.csv.gz", "gz"],
      ["/bad/paper.pdf", "pdf"],
      ["/bad/nul.csv", "binary"],
    ];
    for (const [route, expectedFormat] of expectedRejects) {
      const res = await downloadPublicTableFile(`${serverOrigin}${route}`, { allowPrivateAddresses: true });
      assert.equal(res.ok, false, route);
      assert.equal(res.unsupportedFormat, expectedFormat, route);
      assert.equal(res.finalUrl, `${serverOrigin}${route}`, route);
    }
  });
});

describe("search-log.ts persistent state outside project.json", () => {
  test("persists allowWebSearch, normalizes blocked URLs/DOIs, caps attempts at 50, and checks attempted gaps without touching project.json", async () => {
    const projectDir = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-search-log-")));
    try {
      await createProjectFolder(projectDir, {
        id: "proj-search-log",
        title: "Search Log Test",
        question: "Does X affect Y?",
      });
      const projectJsonBefore = await readFile(path.join(projectDir, "project.json"), "utf8");

      const initial = await readSearchState(projectDir);
      assert.equal(initial.schemaVersion, 1);
      assert.equal(initial.allowWebSearch, false);
      assert.deepEqual(initial.blockedUrls, []);
      assert.deepEqual(initial.blockedDois, []);
      assert.deepEqual(initial.attempts, []);

      const enabled = await setAllowWebSearch(projectDir, true);
      assert.equal(enabled.allowWebSearch, true);
      assert.ok(existsSync(path.join(projectDir, SEARCH_STATE_REL_PATH)));

      assert.equal(normalizeSourceUrl("HTTPS://Example.ORG/Path/Paper.pdf/"), "https://example.org/Path/Paper.pdf");
      assert.equal(normalizeDoi("https://doi.org/10.1038/S41586-024-00001-X."), "10.1038/s41586-024-00001-x");
      assert.equal(normalizeDoi("DOI: 10.1101/2025.01.02.123456"), "10.1101/2025.01.02.123456");

      const afterBlock = await addBlockedSource(projectDir, {
        url: "HTTPS://BioRxiv.ORG/content/10.1101/2025.01.02.123456/",
        finalUrl: "https://www.biorxiv.org/content/10.1101/2025.01.02.123456.full.pdf/",
        doi: "https://dx.doi.org/10.1101/2025.01.02.123456",
      });
      assert.equal(
        isSourceBlocked(afterBlock, { url: "https://biorxiv.org/content/10.1101/2025.01.02.123456" }),
        true,
      );
      assert.equal(
        isSourceBlocked(afterBlock, { finalUrl: "https://WWW.BIORXIV.ORG/content/10.1101/2025.01.02.123456.full.pdf" }),
        true,
      );
      assert.equal(
        isSourceBlocked(afterBlock, { doi: "doi:10.1101/2025.01.02.123456" }),
        true,
      );
      assert.equal(
        isSourceBlocked(afterBlock, { url: "https://doi.org/10.1101/2025.01.02.123456" }),
        true,
      );
      assert.equal(
        isSourceBlocked(afterBlock, { url: "https://example.org/unrelated.pdf", doi: "10.1000/other" }),
        false,
      );

      // Record 55 attempts -> capped at 50 most recent.
      for (let i = 1; i <= 55; i += 1) {
        await recordSearchAttempt(projectDir, {
          query: `query number ${i}`,
          ...(i === 54 ? { targetClaimId: "claim-gap" } : {}),
          kind: i === 55 ? "any" : "data",
          foundCount: i,
          keptCount: 0,
        });
      }
      const reloaded = await readSearchState(projectDir);
      assert.equal(reloaded.attempts.length, MAX_SEARCH_ATTEMPTS);
      assert.equal(reloaded.attempts[0]!.query, "query number 6");
      assert.equal(reloaded.attempts.at(-1)!.query, "query number 55");

      assert.equal(hasAttemptedSearchGap(reloaded, { targetClaimId: "claim-gap", kind: "data" }), true);
      assert.equal(hasAttemptedSearchGap(reloaded, { targetClaimId: "claim-gap", kind: "papers" }), false);
      assert.equal(hasAttemptedSearchGap(reloaded, { query: "  QUERY   NUMBER 55 ", kind: "papers" }), true);
      assert.equal(hasAttemptedSearchGap(reloaded, { query: "query number 1", kind: "data" }), false);

      // project.json must be byte-for-byte untouched so Undo is never invalidated.
      const projectJsonAfter = await readFile(path.join(projectDir, "project.json"), "utf8");
      assert.equal(projectJsonAfter, projectJsonBefore);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });
});

describe("source-fetch.ts validation, staging, promotion, and removal", () => {
  let serverOrigin = "";
  let closeServer: () => Promise<void>;
  let routeHandler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
    res.writeHead(404);
    res.end();
  };
  let matchingPdf: Buffer;
  let mismatchedPdf: Buffer;

  before(async () => {
    matchingPdf = await createPdfBuffer([
      "Metabolic Flux Rewiring Under Heat Stress\nAuthors: A. Researcher and B. Scientist\nDOI: 10.1038/s41586-025-12345-6",
      "Abstract: We quantified metabolic flux across three temperature regimes.",
      "Data Availability: Raw RNA-seq counts are in GSE54321, PRJNA112233,\nSRP778899, ERR445566, DRP998877, E-MTAB-4321, and zenodo.9876543.",
    ]);
    mismatchedPdf = await createPdfBuffer([
      "Completely Unrelated Astrophysics Catalog\nObservations of distant quasars in deep space.",
      "No matching biology content or identifier appears anywhere.",
    ]);
    const server = createServer((req, res) => routeHandler(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address() as AddressInfo;
    serverOrigin = `http://127.0.0.1:${address.port}`;
    closeServer = () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  after(async () => {
    await closeServer();
  });

  test("extractDatasetAccessions (and alias extractPublicAccessions) extracts only genuine dataset accessions and excludes publication DOIs", () => {
    const sample =
      "See GSE12345, gse12345, PRJNA999111, SRP111222, ERR333444, DRP555666, E-MTAB-9090, " +
      "zenodo.1234567, ZENODO:1234567, and https://doi.org/10.1101/2025.02.03.654321 and 10.1038/s41586-025-12345-6.";
    const expected = [
      "GSE12345",
      "PRJNA999111",
      "SRP111222",
      "ERR333444",
      "DRP555666",
      "E-MTAB-9090",
      "ZENODO:1234567",
    ];
    assert.deepEqual(extractDatasetAccessions(sample), expected);
    assert.deepEqual(extractPublicAccessions(sample), expected);
  });

  test("stages validated PDFs and CSV/TSV tables, rejects mismatched PDFs, header-only tables, duplicates, and blocked URLs, and promotes/removes safely", async () => {
    routeHandler = (req, res) => {
      if (req.url?.startsWith("/papers/flux.pdf")) {
        res.writeHead(200, { "Content-Type": "application/pdf" });
        res.end(matchingPdf);
      } else if (req.url === "/papers/wrong.pdf") {
        res.writeHead(200, { "Content-Type": "application/pdf" });
        res.end(mismatchedPdf);
      } else if (req.url === "/tables/flux.tsv") {
        res.writeHead(200, { "Content-Type": "text/tab-separated-values; charset=utf-8" });
        res.end("sample\tcondition\tflux\ns1\t30C\t1.5\ns2\t42C\t3.2\n");
      } else if (req.url === "/tables/header-only.csv") {
        res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8" });
        res.end("sample,condition,flux\n");
      } else if (req.url === "/tables/workbook.xlsx") {
        res.writeHead(200, {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        });
        res.end(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]));
      } else {
        res.writeHead(404);
        res.end();
      }
    };

    const projectDir = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-fetch-proj-")));
    const stagingDir = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-fetch-stage-")));
    try {
      await createProjectFolder(projectDir, {
        id: "proj-fetch",
        title: "Fetch Test",
        question: "Does heat stress rewire flux?",
      });
      const searchState = await readSearchState(projectDir);

      // 1. Valid PDF matched by title/DOI, extracts accessions across page 3.
      const pdfResult = await downloadAndStageFetchedSource(
        {
          id: "cand-1",
          url: `${serverOrigin}/papers/flux.pdf`,
          kind: "paper",
          title: "Metabolic Flux Rewiring Under Heat Stress",
          doi: "10.1038/s41586-025-12345-6",
          forClaimId: "c-1",
          reason: "Independent replication cohort",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: MAX_FETCH_SESSION_BYTES,
          agentProgram: "Claude Code",
          model: "sonnet",
          allowPrivateAddresses: true,
        },
      );
      assert.equal(pdfResult.ok, true);
      assert.equal(pdfResult.record.kind, "paper");
      assert.equal(pdfResult.record.relPath, `${FETCHED_SOURCES_SUBDIR}/flux.pdf`);
      assert.equal(pdfResult.record.doi, "10.1038/s41586-025-12345-6");
      assert.ok(pdfResult.record.extractedAccessions?.includes("GSE54321"));
      assert.ok(pdfResult.record.extractedAccessions?.includes("PRJNA112233"));
      assert.ok(pdfResult.record.extractedAccessions?.includes("ZENODO:9876543"));
      assert.equal(pdfResult.record.extractedAccessions?.some((acc) => acc.startsWith("10.")), false);

      // 1b. Fable m6: PDF title verification requires >=3 significant title words (or all words when 1-2) if DOI doesn't match.
      // Only 2 of 5 significant words ("Metabolic", "Stress") appear in matchingPdf -> must be REJECTED!
      const weakTitleMatch = await downloadAndStageFetchedSource(
        {
          id: "cand-weak-title",
          url: `${serverOrigin}/papers/flux.pdf?weak=1`,
          kind: "paper",
          title: "Metabolic Stress Signaling During Mammalian Development",
          reason: "Only 2 overlapping generic words",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: MAX_FETCH_SESSION_BYTES,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(weakTitleMatch.ok, false);
      assert.match(weakTitleMatch.reason, /matched 2\/3 required title words/);

      // Short 2-word significant title where BOTH match -> ACCEPTED!
      const shortTitleMatch = await downloadAndStageFetchedSource(
        {
          id: "cand-short-title",
          url: `${serverOrigin}/papers/flux.pdf?short=1`,
          kind: "paper",
          title: "Metabolic Rewiring",
          reason: "Short 2-word title matching both words",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: MAX_FETCH_SESSION_BYTES,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(shortTitleMatch.ok, true);

      // Long 10-word title matching only 3 topic words on a different paper -> REJECTED (needs >=6/10).
      const weakLongTitleMatch = await downloadAndStageFetchedSource(
        {
          id: "cand-long-weak",
          url: `${serverOrigin}/papers/flux.pdf?longweak=1`,
          kind: "paper",
          title: "Metabolic Flux Stress Mitochondrial Calcium Signaling Cardiac Myocytes Zebrafish Embryos",
          reason: "Only 3 of 10 significant title words overlap",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: MAX_FETCH_SESSION_BYTES,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(weakLongTitleMatch.ok, false);
      assert.match(weakLongTitleMatch.reason, /matched 3\/6 required title words/);

      // Long 10-word title matching 6/10 significant words on pages 1-2 -> ACCEPTED!
      const strongLongTitleMatch = await downloadAndStageFetchedSource(
        {
          id: "cand-long-strong",
          url: `${serverOrigin}/papers/flux.pdf?longstrong=1`,
          kind: "paper",
          title: "Metabolic Flux Rewiring Heat Stress Temperature Mitochondrial Calcium Cardiac Zebrafish",
          reason: "6 of 10 significant title words match",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: MAX_FETCH_SESSION_BYTES,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(strongLongTitleMatch.ok, true);

      // 2. Duplicate SHA-256 rejected.
      const dupHashResult = await downloadAndStageFetchedSource(
        {
          id: "cand-dup",
          url: `${serverOrigin}/papers/flux.pdf?mirror=1`,
          kind: "paper",
          title: "Metabolic Flux Rewiring Under Heat Stress",
          reason: "Mirror check",
        },
        {
          stagingDir,
          existingSourceHashes: new Set([pdfResult.record.sha256]),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: MAX_FETCH_SESSION_BYTES,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(dupHashResult.ok, false);
      assert.match(dupHashResult.reason, /SHA-256|duplicate/i);

      // 3. Mismatched PDF rejected and removed from stagingDir.
      const stageBeforeMismatch = new Set(await readdir(stagingDir));
      const mismatchResult = await downloadAndStageFetchedSource(
        {
          id: "cand-wrong",
          url: `${serverOrigin}/papers/wrong.pdf`,
          kind: "paper",
          title: "Metabolic Flux Rewiring Under Heat Stress",
          doi: "10.1038/s41586-025-12345-6",
          reason: "Wrong PDF at URL",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: MAX_FETCH_SESSION_BYTES,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(mismatchResult.ok, false);
      assert.match(mismatchResult.reason, /did not match candidate title or DOI/i);
      assert.deepEqual(new Set(await readdir(stagingDir)), stageBeforeMismatch);

      // 4. Valid TSV table stages cleanly.
      const tsvResult = await downloadAndStageFetchedSource(
        {
          id: "cand-tsv",
          url: `${serverOrigin}/tables/flux.tsv`,
          kind: "table",
          title: "Heat stress flux measurements",
          reason: "Direct tabular data",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: MAX_FETCH_SESSION_BYTES,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(tsvResult.ok, true);
      assert.equal(tsvResult.record.kind, "table");
      assert.equal(tsvResult.record.relPath, `${FETCHED_SOURCES_SUBDIR}/flux.tsv`);

      // 5. Header-only CSV rejected and cleaned up.
      const headerOnly = await downloadAndStageFetchedSource(
        {
          id: "cand-empty",
          url: `${serverOrigin}/tables/header-only.csv`,
          kind: "table",
          title: "Header only",
          reason: "Should fail",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: MAX_FETCH_SESSION_BYTES,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(headerOnly.ok, false);
      assert.match(headerOnly.reason, /zero data rows/i);

      // 6. XLSX rejected with unsupportedFormat preserved.
      const xlsxRes = await downloadAndStageFetchedSource(
        {
          id: "cand-xlsx",
          url: `${serverOrigin}/tables/workbook.xlsx`,
          kind: "table",
          title: "Excel table",
          reason: "Should surface unsupportedFormat",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: MAX_FETCH_SESSION_BYTES,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(xlsxRes.ok, false);
      assert.equal(xlsxRes.unsupportedFormat, "xlsx");

      // 7. Blocked source rejected before hitting network.
      const blockedState = await addBlockedSource(projectDir, { url: `${serverOrigin}/papers/flux.pdf` });
      const blockedRes = await downloadAndStageFetchedSource(
        {
          id: "cand-blocked",
          url: `${serverOrigin}/papers/flux.pdf`,
          kind: "paper",
          title: "Metabolic Flux Rewiring Under Heat Stress",
          reason: "Blocked",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState: blockedState,
          remainingSessionBytes: MAX_FETCH_SESSION_BYTES,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(blockedRes.ok, false);
      assert.match(blockedRes.reason, /blocked/i);

      // 8. Promote twice -> collision-safe unique naming (flux.pdf, flux-2.pdf).
      const promoted1 = await promoteFetchedSourceToProject(projectDir, pdfResult.stagedPath, pdfResult.record);
      assert.equal(promoted1.relPath, "fetched/flux.pdf");
      assert.ok(existsSync(path.join(projectDir, "sources", "fetched", "flux.pdf")));

      const promoted2 = await promoteFetchedSourceToProject(projectDir, pdfResult.stagedPath, pdfResult.record);
      assert.equal(promoted2.relPath, "fetched/flux-2.pdf");
      assert.ok(existsSync(path.join(projectDir, "sources", "fetched", "flux-2.pdf")));
      assert.equal(
        createHash("sha256").update(await readFile(path.join(projectDir, "sources", promoted2.relPath))).digest("hex"),
        pdfResult.record.sha256,
      );

      // 8b. Fable m5: tampering staged file before promoteFetchedSourceToProject rejects on SHA-256 mismatch without writing!
      const tamperedStagedPath = path.join(stagingDir, "tampered.pdf");
      await writeFile(tamperedStagedPath, "%PDF-1.4 TAMPERED\n");
      const fetchedBeforeTamper = await readdir(path.join(projectDir, "sources", "fetched"));
      await assert.rejects(
        () => promoteFetchedSourceToProject(projectDir, tamperedStagedPath, pdfResult.record),
        /SHA-256 mismatch/,
      );
      assert.deepEqual(await readdir(path.join(projectDir, "sources", "fetched")), fetchedBeforeTamper);

      // 9. Safe removal inside sources/, absent returns removed: false, traversal & symlinks rejected.
      const removed1 = await removeProjectSourceFile(projectDir, promoted1.relPath);
      assert.deepEqual(removed1, { removed: true, resolvedRelPath: "fetched/flux.pdf" });
      assert.equal(existsSync(path.join(projectDir, "sources", "fetched", "flux.pdf")), false);

      const removedAgain = await removeProjectSourceFile(projectDir, promoted1.relPath);
      assert.deepEqual(removedAgain, { removed: false, resolvedRelPath: "fetched/flux.pdf" });

      await assert.rejects(() => removeProjectSourceFile(projectDir, "../project.json"), /unsafe path segment/i);

      const outsideFile = path.join(stagingDir, "outside.txt");
      await writeFile(outsideFile, "do not delete");
      await symlink(outsideFile, path.join(projectDir, "sources", "evil-link.txt"));
      await assert.rejects(() => removeProjectSourceFile(projectDir, "evil-link.txt"), /symlink/i);
      assert.equal(existsSync(outsideFile), true);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
      await rm(stagingDir, { recursive: true, force: true });
    }
  });

  test("R2-A Astra M18: sessionBudget debits bytes and counts immediately upon download before validation and enforces caps", async () => {
    const tableCsvBytes = Buffer.from("sample,condition,flux\n", "utf8"); // header-only (rejected after download)
    routeHandler = (req, res) => {
      if (req.url === "/papers/wrong.pdf") {
        res.writeHead(200, { "Content-Type": "application/pdf" });
        res.end(mismatchedPdf);
      } else if (req.url?.startsWith("/papers/dup.pdf")) {
        res.writeHead(200, { "Content-Type": "application/pdf" });
        res.end(matchingPdf);
      } else if (req.url === "/tables/header-only.csv") {
        res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8" });
        res.end(tableCsvBytes);
      } else {
        res.writeHead(404);
        res.end();
      }
    };

    const projectDir = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-r2a-budget-proj-")));
    const stagingDir = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-r2a-budget-stage-")));
    try {
      await createProjectFolder(projectDir, {
        id: "proj-budget",
        title: "Budget Test",
        question: "Does budget debit rejected downloads?",
      });
      const searchState = await readSearchState(projectDir);
      const initialBytes = 50_000;
      const budget: FetchSessionBudget = {
        remainingBytes: initialBytes,
        downloadedPapers: 0,
        downloadedTables: 0,
        maxPapers: 2,
        maxTables: 1,
      };

      // 1. Mismatched PDF fails title/DOI verification AFTER download -> debits transport bytes, NOT downloadedPapers!
      const badPdf = await downloadAndStageFetchedSource(
        {
          id: "cand-bad-pdf",
          url: `${serverOrigin}/papers/wrong.pdf`,
          kind: "paper",
          title: "Metabolic Flux Rewiring Under Heat Stress",
          doi: "10.1038/s41586-025-12345-6",
          reason: "Test transport byte debit without paper cap consumption",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: initialBytes,
          sessionBudget: budget,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(badPdf.ok, false);
      assert.equal(badPdf.bytesDownloaded, mismatchedPdf.byteLength);
      assert.equal(budget.downloadedPapers, 0);
      assert.equal(budget.remainingBytes, initialBytes - mismatchedPdf.byteLength);

      // 2. Duplicate SHA-256 PDF fails dedup AFTER download -> debits transport bytes, NOT downloadedPapers!
      const dupSha = createHash("sha256").update(matchingPdf).digest("hex");
      const dupPdf = await downloadAndStageFetchedSource(
        {
          id: "cand-dup-pdf",
          url: `${serverOrigin}/papers/dup.pdf`,
          kind: "paper",
          title: "Metabolic Flux Rewiring Under Heat Stress",
          reason: "Test transport byte debit on SHA-256 duplicate",
        },
        {
          stagingDir,
          existingSourceHashes: new Set([dupSha]),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: initialBytes,
          sessionBudget: budget,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(dupPdf.ok, false);
      assert.equal(dupPdf.bytesDownloaded, matchingPdf.byteLength);
      assert.equal(budget.downloadedPapers, 0);
      assert.equal(budget.remainingBytes, initialBytes - mismatchedPdf.byteLength - matchingPdf.byteLength);

      // 2b. Validated PDFs increment downloadedPapers ONLY upon passing validation (filling maxPapers = 2).
      const validPdf1 = await downloadAndStageFetchedSource(
        {
          id: "cand-ok-pdf-1",
          url: `${serverOrigin}/papers/dup.pdf?ok=1`,
          kind: "paper",
          title: "Metabolic Flux Rewiring Under Heat Stress",
          reason: "Validated paper 1",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: budget.remainingBytes,
          sessionBudget: budget,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(validPdf1.ok, true);
      assert.equal(budget.downloadedPapers, 1);

      const validPdf2 = await downloadAndStageFetchedSource(
        {
          id: "cand-ok-pdf-2",
          url: `${serverOrigin}/papers/dup.pdf?ok=2`,
          kind: "paper",
          title: "Metabolic Flux Rewiring Under Heat Stress",
          reason: "Validated paper 2",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: budget.remainingBytes,
          sessionBudget: budget,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(validPdf2.ok, true);
      assert.equal(budget.downloadedPapers, 2);

      // 3. Paper count cap (downloadedPapers === maxPapers) blocks BEFORE invoking downloadPaperFn!
      let paperFnCalled = false;
      const cappedPaper = await downloadAndStageFetchedSource(
        {
          id: "cand-over-cap",
          url: `${serverOrigin}/papers/dup.pdf?third=1`,
          kind: "paper",
          title: "Third paper",
          reason: "Should be blocked by count cap",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: initialBytes,
          sessionBudget: budget,
          allowPrivateAddresses: true,
          downloadPaperFn: async () => {
            paperFnCalled = true;
            throw new Error("Should not be invoked when paper cap is reached");
          },
        },
      );
      assert.equal(cappedPaper.ok, false);
      assert.equal(paperFnCalled, false);
      assert.equal(cappedPaper.bytesDownloaded, 0);
      assert.match(cappedPaper.reason, /paper download limit/i);

      // 4. Header-only table fails validation AFTER download -> debits transport bytes, NOT downloadedTables!
      const bytesBeforeTable = budget.remainingBytes;
      const badTable = await downloadAndStageFetchedSource(
        {
          id: "cand-bad-table",
          url: `${serverOrigin}/tables/header-only.csv`,
          kind: "table",
          title: "Header only",
          reason: "Test transport byte debit without table cap consumption",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: initialBytes,
          sessionBudget: budget,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(badTable.ok, false);
      assert.equal(badTable.bytesDownloaded, tableCsvBytes.byteLength);
      assert.equal(budget.downloadedTables, 0);
      assert.equal(budget.remainingBytes, bytesBeforeTable - tableCsvBytes.byteLength);

      // 4b. Validated table increments downloadedTables to 1 (filling maxTables = 1).
      const validTableCsv = Buffer.from("sample,condition,flux\ns1,heat,12.4\ns2,ctrl,8.1\n", "utf8");
      const okTable = await downloadAndStageFetchedSource(
        {
          id: "cand-ok-table",
          url: `${serverOrigin}/tables/valid.csv`,
          kind: "table",
          title: "Valid flux table",
          reason: "Validated table 1",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: budget.remainingBytes,
          sessionBudget: budget,
          allowPrivateAddresses: true,
          downloadTableFn: async (url) => ({
            ok: true,
            format: "csv",
            fileName: "valid.csv",
            bytes: validTableCsv,
            finalUrl: url,
          }),
        },
      );
      assert.equal(okTable.ok, true);
      assert.equal(budget.downloadedTables, 1);

      // 5. Table count cap blocks BEFORE invoking downloadTableFn!
      let tableFnCalled = false;
      const cappedTable = await downloadAndStageFetchedSource(
        {
          id: "cand-over-table-cap",
          url: `${serverOrigin}/tables/header-only.csv?second=1`,
          kind: "table",
          title: "Second table",
          reason: "Should be blocked by table cap",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: initialBytes,
          sessionBudget: budget,
          allowPrivateAddresses: true,
          downloadTableFn: async () => {
            tableFnCalled = true;
            throw new Error("Should not be invoked when table cap is reached");
          },
        },
      );
      assert.equal(cappedTable.ok, false);
      assert.equal(tableFnCalled, false);
      assert.equal(cappedTable.bytesDownloaded, 0);
      assert.match(cappedTable.reason, /table download limit/i);

      // 6. Exhausted byte budget (remainingBytes <= 0) blocks BEFORE invoking downloader!
      const zeroByteBudget: FetchSessionBudget = {
        remainingBytes: 0,
        downloadedPapers: 0,
        downloadedTables: 0,
        maxPapers: 3,
        maxTables: 1,
      };
      let zeroByteCalled = false;
      const exhaustedBytes = await downloadAndStageFetchedSource(
        {
          id: "cand-zero-bytes",
          url: `${serverOrigin}/papers/dup.pdf?zero=1`,
          kind: "paper",
          title: "Zero budget",
          reason: "Blocked by byte budget",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: initialBytes,
          sessionBudget: zeroByteBudget,
          allowPrivateAddresses: true,
          downloadPaperFn: async () => {
            zeroByteCalled = true;
            throw new Error("Should not be invoked when remainingBytes <= 0");
          },
        },
      );
      assert.equal(exhaustedBytes.ok, false);
      assert.equal(zeroByteCalled, false);
      assert.equal(exhaustedBytes.bytesDownloaded, 0);
      assert.match(exhaustedBytes.reason, /byte limit/i);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
      await rm(stagingDir, { recursive: true, force: true });
    }
  });

  test("R3-A Astra M18: rejected 94-byte ZIP table and rejected HTML+non-PDF paper responses account for received bytes and debit sessionBudget", async () => {
    // Exact 94-byte ZIP archive payload (PK\x03\x04 header + 90 bytes).
    const zip94 = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(90, 0x41)]);
    assert.equal(zip94.byteLength, 94);

    const htmlLanding = Buffer.from(
      `<!doctype html><html><head><meta name="citation_pdf_url" content="${serverOrigin}/papers/not-pdf.bin"></head><body>Landing</body></html>`,
      "utf8",
    );
    const badPdfPayload = Buffer.from("NOT-A-PDF-RESPONSE-PAYLOAD-BYTES-1234567890", "utf8");

    routeHandler = (req, res) => {
      if (req.url === "/tables/archive.zip") {
        res.writeHead(200, { "Content-Type": "application/zip" });
        res.end(zip94);
      } else if (req.url === "/papers/landing.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(htmlLanding);
      } else if (req.url === "/papers/not-pdf.bin") {
        res.writeHead(200, { "Content-Type": "application/pdf" });
        res.end(badPdfPayload);
      } else {
        res.writeHead(404);
        res.end();
      }
    };

    const projectDir = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-r3a-m18-proj-")));
    const stagingDir = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-r3a-m18-stage-")));
    try {
      await createProjectFolder(projectDir, {
        id: "proj-r3a-m18",
        title: "R3-A M18 Transport Byte Accounting",
        question: "Do rejected HTTP responses debit transport bytes?",
      });
      const searchState = await readSearchState(projectDir);

      // 1. Direct downloadPublicTableFile on 94-byte ZIP reports bytesDownloaded === 94 on failure.
      const directZip = await downloadPublicTableFile(`${serverOrigin}/tables/archive.zip`, {
        allowPrivateAddresses: true,
      });
      assert.equal(directZip.ok, false);
      assert.equal(directZip.unsupportedFormat, "zip");
      assert.equal(directZip.bytesDownloaded, 94);

      // 2. downloadAndStageFetchedSource debits sessionBudget.remainingBytes by 94 and returns bytesDownloaded === 94.
      const initialBytes = 10_000;
      const budget: FetchSessionBudget = {
        remainingBytes: initialBytes,
        downloadedPapers: 0,
        downloadedTables: 0,
        maxPapers: 3,
        maxTables: 1,
      };
      const stagedZip = await downloadAndStageFetchedSource(
        {
          id: "cand-zip-94",
          url: `${serverOrigin}/tables/archive.zip`,
          kind: "table",
          title: "Rejected ZIP table",
          reason: "Test transport byte accounting on rejected ZIP",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: initialBytes,
          sessionBudget: budget,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(stagedZip.ok, false);
      assert.equal(stagedZip.unsupportedFormat, "zip");
      assert.equal(stagedZip.bytesDownloaded, 94);
      assert.equal(budget.remainingBytes, initialBytes - 94);

      // 3. Landing-page HTML + rejected PDF body accumulates BOTH response bodies in bytesDownloaded and debits budget.
      const expectedPaperBytes = htmlLanding.byteLength + badPdfPayload.byteLength;
      const stagedLanding = await downloadAndStageFetchedSource(
        {
          id: "cand-landing-bad-pdf",
          url: `${serverOrigin}/papers/landing.html`,
          kind: "paper",
          title: "Landing with non-PDF target",
          reason: "Test cumulative transport byte accounting across landing + PDF hop",
        },
        {
          stagingDir,
          existingSourceHashes: new Set(),
          existingUrls: new Set(),
          searchState,
          remainingSessionBytes: budget.remainingBytes,
          sessionBudget: budget,
          allowPrivateAddresses: true,
        },
      );
      assert.equal(stagedLanding.ok, false);
      assert.equal(stagedLanding.bytesDownloaded, expectedPaperBytes);
      assert.equal(budget.remainingBytes, initialBytes - 94 - expectedPaperBytes);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
      await rm(stagingDir, { recursive: true, force: true });
    }
  });

  test("filterRecommendationsAgainstLocalSources deduplicates local PDFs by DOI or full 25+ char title, fails open on corrupt PDFs, and matches dataset accessions only against local non-PDF filenames", async () => {
    const projectDir = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-local-dedup-")));
    try {
      await createProjectFolder(projectDir, {
        id: "proj-local-dedup",
        title: "Local Recommendation Deduplication",
        question: "Does heat stress rewire flux?",
      });
      const sourcesDir = path.join(projectDir, "sources");
      await mkdir(path.join(sourcesDir, FETCHED_SOURCES_SUBDIR), { recursive: true });

      // Write local PDF with DOI, full title, and cited GSE54321 accession on page 2 (must NOT filter GSE54321 table rec!).
      const localPdfDoc = await PDFDocument.create();
      localPdfDoc.setTitle("Metadata Only Title For Ribosome Profiling Across Thermal Stress");
      const font = await localPdfDoc.embedFont(StandardFonts.Helvetica);
      const p1 = localPdfDoc.addPage([612, 792]);
      p1.drawText("Metabolic Flux Rewiring Under Heat Stress in Yeast", { x: 50, y: 740, size: 12, font });
      p1.drawText("DOI: 10.1038/s41586-025-12345-6.", { x: 50, y: 720, size: 11, font });
      const p2 = localPdfDoc.addPage([612, 792]);
      p2.drawText("Sequencing dataset GSE54321 is cited in Methods.", { x: 50, y: 740, size: 11, font });
      p2.drawText("References: Cited Paper On Page Two Should Never Be Filtered 10.1093/nar/gkz9999", {
        x: 50,
        y: 710,
        size: 10,
        font,
      });
      const localPdfBytes = Buffer.from(await localPdfDoc.save());

      // Also write a 1-page commentary PDF with a References section on page 1 citing another DOI & title.
      const commentPdfDoc = await PDFDocument.create();
      const cp1 = commentPdfDoc.addPage([612, 792]);
      cp1.drawText("Short Commentary on Thermal Adaptation", { x: 50, y: 740, size: 12, font });
      cp1.drawText("References", { x: 50, y: 690, size: 11, font });
      cp1.drawText("1. Cited Reference Paper Title Beyond Twenty Five Characters (10.1126/science.abc1234)", {
        x: 50,
        y: 670,
        size: 10,
        font,
      });
      const commentPdfBytes = Buffer.from(await commentPdfDoc.save());

      await writeFile(path.join(sourcesDir, "local-paper.pdf"), localPdfBytes);
      await writeFile(path.join(sourcesDir, "short-commentary.pdf"), commentPdfBytes);
      await writeFile(path.join(sourcesDir, "corrupt-scan.pdf"), Buffer.from("NOT_A_VALID_PDF_BYTES"));
      await writeFile(path.join(sourcesDir, "GSE99887_counts.csv"), "gene,val\nACT1,10\n", "utf8");
      await writeFile(path.join(sourcesDir, FETCHED_SOURCES_SUBDIR, "fetched-paper.pdf"), localPdfBytes);

      const sources: V2SourceInfo[] = [
        { name: "local-paper.pdf", sizeBytes: localPdfBytes.byteLength, kind: "pdf", origin: "local" },
        { name: "short-commentary.pdf", sizeBytes: commentPdfBytes.byteLength, kind: "pdf", origin: "local" },
        { name: "corrupt-scan.pdf", sizeBytes: 21, kind: "pdf", origin: "local" },
        { name: "GSE99887_counts.csv", sizeBytes: 17, kind: "csv", origin: "local" },
        { name: "fetched/fetched-paper.pdf", sizeBytes: localPdfBytes.byteLength, kind: "pdf", origin: "fetched" },
      ];

      const now = "2026-12-21T00:00:00Z";
      const recs: RecommendedSourceRecord[] = [
        {
          id: "rec-doi-field",
          url: "https://example.org/paper-a",
          kind: "paper",
          title: "Short alias title",
          doi: "https://doi.org/10.1038/S41586-025-12345-6",
          reason: "Matches local PDF DOI field",
          discoveredAt: now,
        },
        {
          id: "rec-doi-url",
          url: "https://doi.org/10.1038/s41586-025-12345-6",
          kind: "paper",
          title: "Another short alias",
          reason: "Matches local PDF DOI extracted from URL",
          discoveredAt: now,
        },
        {
          id: "rec-full-title-text",
          url: "https://example.org/mirror-no-doi",
          kind: "paper",
          title: "Metabolic Flux Rewiring Under Heat Stress in Yeast!",
          reason: "Matches full 25+ char title on page 1",
          discoveredAt: now,
        },
        {
          id: "rec-pdfinfo-title",
          url: "https://example.org/pdfinfo-mirror",
          kind: "paper",
          title: "Metadata Only Title For Ribosome Profiling Across Thermal Stress",
          reason: "Matches pdfinfo Title metadata",
          discoveredAt: now,
        },
        {
          id: "rec-three-shared-words",
          url: "https://example.org/unrelated-follow-up",
          kind: "paper",
          title: "Metabolic Flux Rewiring in Mammalian Cardiac Tissue During Hypoxia",
          reason: "Shares 3+ words ('Metabolic', 'Flux', 'Rewiring') but is a different paper",
          discoveredAt: now,
        },
        {
          id: "rec-dataset-in-pdf-only",
          url: "https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=GSE54321",
          kind: "table",
          title: "GSE54321 raw RNA-seq counts",
          reason: "Cited inside local PDF only — must NOT be filtered out",
          discoveredAt: now,
        },
        {
          id: "rec-dataset-local-csv",
          url: "https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=GSE99887",
          kind: "table",
          title: "GSE99887 expression table",
          reason: "Already present as local GSE99887_counts.csv",
          discoveredAt: now,
        },
        {
          id: "rec-dataset-prefix-nonmatch",
          url: "https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=GSE9988",
          kind: "table",
          title: "GSE9988 distinct shorter accession",
          reason: "Must not false-match GSE99887_counts.csv",
          discoveredAt: now,
        },
        {
          id: "rec-cited-on-page-2",
          url: "https://doi.org/10.1093/nar/gkz9999",
          doi: "10.1093/nar/gkz9999",
          kind: "paper",
          title: "Cited Paper On Page Two Should Never Be Filtered",
          reason: "Cited on page 2 only — must remain recommended",
          discoveredAt: now,
        },
        {
          id: "rec-cited-in-page1-refs",
          url: "https://doi.org/10.1126/science.abc1234",
          doi: "10.1126/science.abc1234",
          kind: "paper",
          title: "Cited Reference Paper Title Beyond Twenty Five Characters",
          reason: "Cited inside References section of short commentary — must remain recommended",
          discoveredAt: now,
        },
      ];

      const filtered = await filterRecommendationsAgainstLocalSources(projectDir, sources, recs);
      const keptIds = filtered.map((r) => r.id);
      assert.deepEqual(keptIds, [
        "rec-three-shared-words",
        "rec-dataset-in-pdf-only",
        "rec-dataset-prefix-nonmatch",
        "rec-cited-on-page-2",
        "rec-cited-in-page1-refs",
      ]);

      // Calling a second time exercises the in-memory LRU cache with identical results.
      const filteredCached = await filterRecommendationsAgainstLocalSources(projectDir, sources, recs);
      assert.deepEqual(
        filteredCached.map((r) => r.id),
        keptIds,
      );
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });
});

describe("AgentProgram webAccess flag and hot-spare sessionKey isolation", () => {
  test("ClaudeCodeConnection toggles WebFetch/WebSearch flags and isolates hot spares by webAccess", async () => {
    const boardFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v131-claude-")));
    const packageCacheFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v131-cache-")));
    const connection = new ClaudeCodeConnection(STAND_IN_CLAUDE, { stopGraceMs: 200 });
    try {
      const baseReq = {
        boardFolder,
        instruction: "finish",
        model: "sonnet",
        effort: "medium",
        runLogFile: path.join(boardFolder, "run.jsonl"),
        packageCacheFolder,
        pythonsFolder: path.join(boardFolder, "pythons"),
        uvPath: path.join(boardFolder, "uv"),
      };

      // First run: default (webAccess omitted -> true)
      await connection.startRun({ ...baseReq, runLogFile: path.join(boardFolder, "run-on.jsonl") }, () => {}).done;
      const callOn = JSON.parse(await readFile(path.join(boardFolder, "stand-in-call.json"), "utf8")) as {
        args: string[];
        pid: number;
      };
      const valueOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
      assert.equal(valueOf(callOn.args, "--allowedTools"), "Bash,WebFetch,WebSearch");
      assert.ok(valueOf(callOn.args, "--tools")?.includes("WebSearch"));
      assert.ok(!callOn.args.includes("--disallowedTools"));

      // Wait for the webAccess=true hot spare to warm up.
      const sparesAfterOn = await waitForSpares(boardFolder, 1);
      const webOnSparePid = sparesAfterOn[0]!.pid;

      // Second run: webAccess: false MUST NOT reuse the webAccess=true spare!
      await connection.startRun({ ...baseReq, runLogFile: path.join(boardFolder, "run-off.jsonl"), webAccess: false }, () => {}).done;
      const callOff = JSON.parse(await readFile(path.join(boardFolder, "stand-in-call.json"), "utf8")) as {
        args: string[];
        pid: number;
      };
      assert.notEqual(callOff.pid, webOnSparePid, "webAccess: false must not reuse a webAccess: true hot spare");
      assert.equal(valueOf(callOff.args, "--allowedTools"), "Bash");
      assert.equal(valueOf(callOff.args, "--disallowedTools"), "WebFetch,WebSearch");
      assert.ok(!valueOf(callOff.args, "--tools")?.includes("WebSearch"));
      assert.ok(!valueOf(callOff.args, "--tools")?.includes("WebFetch"));
    } finally {
      await connection.close();
      await rm(boardFolder, { recursive: true, force: true });
      await rm(packageCacheFolder, { recursive: true, force: true });
    }
  });

  test("CodexConnection switches web_search between live and disabled while keeping sandbox network intact and isolating hot spares", async () => {
    const boardFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v131-codex-")));
    const packageCacheFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v131-codex-cache-")));
    const connection = new CodexConnection(STAND_IN_CODEX, { stopGraceMs: 200 });
    try {
      const baseReq = {
        boardFolder,
        instruction: "finish",
        model: "gpt-stand-in",
        effort: "medium",
        runLogFile: path.join(boardFolder, "run.jsonl"),
        packageCacheFolder,
        pythonsFolder: path.join(boardFolder, "pythons"),
        uvPath: path.join(boardFolder, "uv"),
      };
      const configsOf = (args: string[]) => args.flatMap((arg, idx) => (arg === "--config" ? [args[idx + 1]] : []));

      await connection.startRun({ ...baseReq, runLogFile: path.join(boardFolder, "run-on.jsonl") }, () => {}).done;
      const callOn = JSON.parse(await readFile(path.join(boardFolder, "stand-in-call.json"), "utf8")) as {
        args: string[];
        pid: number;
      };
      assert.ok(configsOf(callOn.args).includes('web_search="live"'));

      const sparesAfterOn = await waitForSpares(boardFolder, 1);
      const webOnSparePid = sparesAfterOn[0]!.pid;

      await connection.startRun({ ...baseReq, runLogFile: path.join(boardFolder, "run-off.jsonl"), webAccess: false }, () => {}).done;
      const callOff = JSON.parse(await readFile(path.join(boardFolder, "stand-in-call.json"), "utf8")) as {
        args: string[];
        pid: number;
      };
      assert.notEqual(callOff.pid, webOnSparePid, "webAccess: false must not reuse a webAccess: true Codex hot spare");
      const offConfigs = configsOf(callOff.args);
      assert.ok(offConfigs.includes('web_search="disabled"'));
      assert.ok(!offConfigs.includes('web_search="live"'));
      assert.ok(offConfigs.includes("sandbox_workspace_write.network_access=false"));
      assert.ok(!offConfigs.includes("sandbox_workspace_write.network_access=true"));
    } finally {
      await connection.close();
      await rm(boardFolder, { recursive: true, force: true });
      await rm(packageCacheFolder, { recursive: true, force: true });
    }
  });

  test("AntigravityConnection & createAntigravitySettings enforce webAccess: false and isolate hot spares", async () => {
    const boardFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v131-agy-")));
    const dataParent = defaultUserDataParent();
    await mkdir(dataParent, { recursive: true });
    const dataFolder = await realpath(await mkdtemp(path.join(dataParent, "deep-dive-v131-agy-data-")));
    const packageCacheFolder = path.join(dataFolder, "package-cache");
    const pythonsFolder = path.join(dataFolder, "python");
    const uvPath = path.join(dataFolder, "uv");
    await mkdir(packageCacheFolder);
    await mkdir(pythonsFolder);
    await writeFile(uvPath, "#!/bin/sh\n", { mode: 0o755 });
    const connection = new AntigravityConnection(STAND_IN_ANTIGRAVITY, {
      profileHome: path.join(dataFolder, "antigravity"),
      stopGraceMs: 200,
    });
    try {
      const settingsOn = createAntigravitySettings({ packageCacheFolder, pythonsFolder, uvPath });
      assert.ok(settingsOn.permissions.allow.includes("read_url(*)"));
      assert.ok(!settingsOn.permissions.deny.includes("read_url(*)"));
      assert.ok(!settingsOn.permissions.deny.includes("search_web"));
      assert.ok(!settingsOn.permissions.deny.includes("search_web(*)"));

      const settingsOff = createAntigravitySettings({ packageCacheFolder, pythonsFolder, uvPath, webAccess: false });
      assert.ok(!settingsOff.permissions.allow.includes("read_url(*)"));
      assert.ok(settingsOff.permissions.deny.includes("read_url(*)"));
      assert.ok(settingsOff.permissions.deny.includes("execute_url(*)"));
      assert.ok(settingsOff.permissions.deny.includes("search_web"));
      assert.ok(settingsOff.permissions.deny.includes("search_web(*)"));

      const baseReq = {
        boardFolder,
        instruction: "finish",
        model: "gemini-stand-in",
        effort: "medium",
        runLogFile: path.join(boardFolder, "run.jsonl"),
        packageCacheFolder,
        pythonsFolder,
        uvPath,
      };
      await connection.startRun({ ...baseReq, runLogFile: path.join(boardFolder, "run-on.jsonl") }, () => {}).done;
      const sparesAfterOn = await waitForSpares(boardFolder, 1);
      const webOnSparePid = sparesAfterOn[0]!.pid;

      await connection.startRun({ ...baseReq, runLogFile: path.join(boardFolder, "run-off.jsonl"), webAccess: false }, () => {}).done;
      const callOff = JSON.parse(await readFile(path.join(boardFolder, "stand-in-call.json"), "utf8")) as {
        args: string[];
        pid: number;
      };
      assert.notEqual(callOff.pid, webOnSparePid, "webAccess: false must not reuse a webAccess: true Antigravity hot spare");
      const passedSettings = JSON.parse(callOff.args[callOff.args.indexOf("--settings") + 1]!) as {
        permissions: { allow: string[]; deny: string[] };
      };
      assert.ok(!passedSettings.permissions.allow.includes("read_url(*)"));
      assert.ok(passedSettings.permissions.deny.includes("read_url(*)"));
      assert.ok(passedSettings.permissions.deny.includes("search_web"));
      assert.ok(passedSettings.permissions.deny.includes("search_web(*)"));
    } finally {
      await connection.close();
      await rm(boardFolder, { recursive: true, force: true });
      await rm(dataFolder, { recursive: true, force: true });
    }
  });

  test("LocalFakeV2AgentProgram records lastRequest.webAccess", async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v131-fake-")));
    try {
      const fake = new LocalFakeV2AgentProgram();
      const run = fake.startRun(
        {
          boardFolder: dir,
          instruction: "not a targeted run",
          model: "fake-v2",
          runLogFile: path.join(dir, "run.jsonl"),
          packageCacheFolder: dir,
          pythonsFolder: dir,
          uvPath: "",
          webAccess: false,
        },
        () => {},
      );
      await run.stop();
      await run.done;
      assert.equal(fake.lastRequest?.webAccess, false);
      assert.equal(fake.recordedRequests.length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
