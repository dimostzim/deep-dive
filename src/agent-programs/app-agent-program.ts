// The agent programs the app runs: Claude Code, Codex and Antigravity, or, for development and E2E checks,
// a deterministic local v2 fake agent program that emits valid v2 proposals and reproducible data checks.

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentModel, AgentProgram, AgentRun, RunRequest } from "./agent-program.ts";
import { ANTIGRAVITY_NAME, AntigravityConnection } from "./antigravity.ts";
import { CLAUDE_CODE_NAME, ClaudeCodeConnection } from "./claude-code.ts";
import { CODEX_NAME, CodexConnection } from "./codex.ts";

export const FAKE_AGENT_PROGRAM_NAME = "Fake agent program";
export const FAKE_MODEL: AgentModel = {
  name: "fake-v2",
  displayName: "Fake v2",
  efforts: ["medium"],
};

const FAKE_DATA_CHECK_SCRIPT = `import argparse
import csv
import json
import math
import sys
from pathlib import Path


def parse_float(raw: str) -> float | None:
    text = raw.strip()
    if text == "" or text.lower() in {"na", "n/a", "nan", "null", "none", "."}:
        return None
    try:
        value = float(text)
    except ValueError:
        return None
    return value if math.isfinite(value) else None


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    params = json.loads(Path(args.params).read_text(encoding="utf-8"))
    if params.get("fail_run") is True:
        sys.stderr.write("Requested deterministic parameter failure.\\n")
        sys.exit(2)

    scale = float(params.get("scale", 1.0))
    if not math.isfinite(scale) or scale <= 0.0:
        sys.stderr.write("Parameter scale must be a positive finite number.\\n")
        sys.exit(2)
    min_value = float(params.get("min_value", -1e9))

    input_file = str(params["input_file"])
    value_column = str(params["value_column"])
    delimiter = str(params.get("delimiter", ","))
    condition_column = params.get("condition_column")
    group_a = params.get("group_a")
    group_b = params.get("group_b")

    csv_path = Path("sources") / input_file
    values: list[float] = []
    group_a_vals: list[float] = []
    group_b_vals: list[float] = []

    with csv_path.open("r", encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle, delimiter=delimiter)
        for row in reader:
            raw_val = row.get(value_column)
            if raw_val is None:
                continue
            parsed = parse_float(raw_val)
            if parsed is None:
                continue
            scaled = parsed * scale
            values.append(scaled)
            if condition_column and group_a is not None and group_b is not None:
                cond = (row.get(str(condition_column)) or "").strip()
                if cond == str(group_a):
                    group_a_vals.append(scaled)
                elif cond == str(group_b):
                    group_b_vals.append(scaled)

    if len(values) == 0:
        sys.stderr.write(f"No finite numeric values found in column {value_column!r}.\\n")
        sys.exit(2)

    mean_value = round(sum(values) / len(values), 4)
    has_two_groups = len(group_a_vals) > 0 and len(group_b_vals) > 0
    if has_two_groups:
        mean_a = sum(group_a_vals) / len(group_a_vals)
        mean_b = sum(group_b_vals) / len(group_b_vals)
        primary_metric = round(mean_a - mean_b, 4)
        verdict = "supports" if primary_metric >= min_value else "contradicts"
        summary = (
            f"Mean difference ({group_a} minus {group_b}) in {value_column} is "
            f"{primary_metric:.2f} across {len(values)} rows (scale={scale:.2f})."
        )
    else:
        primary_metric = mean_value
        verdict = "supports" if mean_value >= min_value else "contradicts"
        summary = f"Mean {value_column} is {mean_value:.2f} across {len(values)} rows (scale={scale:.2f})."

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    bar_width = max(24, min(220, int(abs(primary_metric) * 8) + 40))
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="180" viewBox="0 0 420 180">'
        '<rect width="420" height="180" fill="#ffffff"/>'
        f'<text x="20" y="34" font-family="sans-serif" font-size="13" fill="#111827">{value_column}: {primary_metric:.2f} (n={len(values)}, scale={scale:.2f})</text>'
        f'<rect x="20" y="64" width="{bar_width}" height="44" rx="4" fill="#2563eb"/>'
        f'<line x1="20" y1="136" x2="390" y2="136" stroke="#94a3b8" stroke-width="1"/>'
        "</svg>\\n"
    )
    (out_dir / "figure.svg").write_text(svg, encoding="utf-8")

    payload = {
        "verdict": verdict,
        "summary": summary,
        "metrics": {
            "mean_value": mean_value,
            "effect": primary_metric,
            "scale": round(scale, 4),
            "n_rows": len(values),
        },
        "intervals": {
            "effect": {"low": round(primary_metric - 0.5, 4), "high": round(primary_metric + 0.5, 4)},
        },
        "figurePath": "figure.svg",
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")


if __name__ == "__main__":
    main()
`;

interface DiscoveredTabularSource {
  fileName: string;
  delimiter: "," | "\t";
  valueColumn: string;
  unitColumn?: string;
  conditionColumn?: string;
  groupA?: string;
  groupB?: string;
  groupColumns: string[];
}

async function discoverFirstTabularSource(boardFolder: string): Promise<DiscoveredTabularSource | undefined> {
  const sourcesDir = path.join(boardFolder, "sources");
  const entries = (await readdir(sourcesDir).catch(() => [] as string[])).sort();
  const tabularFile = entries.find((name) => /\.(csv|tsv)$/i.test(name));
  if (tabularFile === undefined) return undefined;

  const raw = await readFile(path.join(sourcesDir, tabularFile), "utf8").catch(() => "");
  const lines = raw
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 2) return undefined;

  const delimiter: "," | "\t" = tabularFile.toLowerCase().endsWith(".tsv") || lines[0]!.includes("\t") ? "\t" : ",";
  const headers = lines[0]!.split(delimiter).map((col) => col.trim().replace(/^"|"$/g, ""));
  const rows = lines.slice(1, 200).map((line) => line.split(delimiter).map((cell) => cell.trim().replace(/^"|"$/g, "")));

  let valueColumn: string | undefined;
  let conditionColumn: string | undefined;
  let groupA: string | undefined;
  let groupB: string | undefined;
  let unitColumn: string | undefined;
  const groupColumns: string[] = [];

  for (let colIdx = 0; colIdx < headers.length; colIdx += 1) {
    const header = headers[colIdx]!;
    if (header === "") continue;
    const colValues = rows.map((row) => row[colIdx] ?? "").filter((cell) => cell !== "");
    if (colValues.length === 0) continue;

    const numericCount = colValues.filter((cell) => Number.isFinite(Number(cell))).length;
    if (numericCount === colValues.length) {
      valueColumn = header;
      continue;
    }

    const distinct = [...new Set(colValues)];
    if (unitColumn === undefined && distinct.length === colValues.length && /(?:^|_)(?:id|sample|subject|patient)$/i.test(header)) {
      unitColumn = header;
      continue;
    }
    if (conditionColumn === undefined && distinct.length === 2) {
      conditionColumn = header;
      const sorted = [...distinct].sort();
      const controlIdx = sorted.findIndex((label) => /^(?:vehicle|control|ctrl|untreated|sham|baseline|wt|wildtype)$/i.test(label));
      if (controlIdx === 0 || controlIdx === 1) {
        groupB = sorted[controlIdx];
        groupA = sorted[1 - controlIdx];
      } else {
        groupB = sorted[0];
        groupA = sorted[1];
      }
      continue;
    }
    if (distinct.length >= 2 && distinct.length < colValues.length && groupColumns.length < 2) {
      groupColumns.push(header);
    }
  }

  if (valueColumn === undefined) return undefined;
  return {
    fileName: tabularFile,
    delimiter,
    valueColumn,
    ...(unitColumn !== undefined ? { unitColumn } : {}),
    ...(conditionColumn !== undefined && groupA !== undefined && groupB !== undefined
      ? { conditionColumn, groupA, groupB }
      : {}),
    groupColumns,
  };
}

async function pickFreshIds(boardFolder: string, sequence: number): Promise<{ checkId: string; claimId: string }> {
  const existingChecks = new Set(await readdir(path.join(boardFolder, "checks")).catch(() => [] as string[]));
  const existingClaims = new Set<string>();
  const claimsRaw = await readFile(path.join(boardFolder, "claims.json"), "utf8").catch(() => "");
  if (claimsRaw !== "") {
    try {
      const parsed = JSON.parse(claimsRaw) as { claims?: { id?: string }[] };
      for (const claim of parsed.claims ?? []) {
        if (typeof claim.id === "string") existingClaims.add(claim.id);
      }
    } catch {
      // Ignore unreadable claims.json; fall back to sequence counter.
    }
  }
  let n = Math.max(1, sequence);
  while (existingChecks.has(`fake-check-${n}`) || existingClaims.has(`fake-claim-${n}`)) {
    n += 1;
  }
  return { checkId: `fake-check-${n}`, claimId: `fake-claim-${n}` };
}

/** Deterministic local v2 fake agent program used by `--fake-agent-program` and clean-build E2E validation. */
export class LocalFakeV2AgentProgram implements AgentProgram {
  readonly name = FAKE_AGENT_PROGRAM_NAME;
  readonly defaultChoice = { model: FAKE_MODEL.name, effort: "medium" };
  lastRequest?: RunRequest;
  readonly recordedRequests: RunRequest[] = [];
  private runSequence = 0;

  async listModels(): Promise<AgentModel[]> {
    return [FAKE_MODEL];
  }

  async readLimits() {
    return {
      name: this.name,
      status: "ok" as const,
      plan: "Local deterministic test",
      buckets: [],
      updatedAt: new Date().toISOString(),
    };
  }

  startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
    this.lastRequest = request;
    this.recordedRequests.push(request);
    let stopped = false;
    const sequence = ++this.runSequence;
    const done = (async () => {
      if (stopped) return;
      const stagingDir = request.extraWritableFolders?.[0] ?? request.boardFolder;
      await mkdir(stagingDir, { recursive: true });
      const instruction = request.instruction;

      if (instruction.includes('Turn A proposal.json') || instruction.includes('"fetch": [...]')) {
        reportProgress("Checking local fake discovery");
        await writeFile(path.join(stagingDir, "proposal.json"), `${JSON.stringify({ fetch: [] }, null, 2)}\n`, "utf8");
        return;
      }

      if (instruction.includes('"workstreams"')) {
        reportProgress("Planning deterministic investigation");
        const plan = instruction.includes('"singleWorker"')
          ? { singleWorker: true }
          : {
              workstreams: [
                {
                  id: "ws-primary",
                  title: "Primary tabular verification",
                  prompt: "Run a reproducible primary data check on the imported table.",
                },
              ],
            };
        await writeFile(path.join(stagingDir, "proposal.json"), `${JSON.stringify(plan, null, 2)}\n`, "utf8");
        return;
      }

      if (instruction.includes("do NOT propose `checks` or `changes`")) {
        reportProgress("Synthesizing deterministic answer");
        const synthesis = {
          answerSummary:
            "Quantitative measurements in the local dataset support a reproducible directional shift across observed samples; conclusions remain scoped to this dataset.",
          hypotheses: [],
        };
        await writeFile(path.join(stagingDir, "proposal.json"), `${JSON.stringify(synthesis, null, 2)}\n`, "utf8");
        return;
      }

      if (instruction.includes("directionQuestions")) {
        reportProgress("Reviewing project direction");
        const needsSetQuestion =
          instruction.includes('EXACTLY 1 question with `"effect": "sets-question"`') ||
          instruction.includes('EXACTLY 1 crisp multiple-choice question (`"effect": "sets-question"`)') ||
          instruction.includes("exactly 1 sets-question");
        const sourceEntries = (await readdir(path.join(request.boardFolder, "sources"), { withFileTypes: true }).catch(() => []))
          .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
          .map((entry) => entry.name)
          .sort();
        const sourceFileName = sourceEntries[0];
        const direction = {
          overviewSummary: "The project includes local data files ready for reproducible quantitative testing.",
          directionQuestions:
            needsSetQuestion && sourceFileName !== undefined
              ? [
                  {
                    id: "q-direction-1",
                    effect: "sets-question",
                    prompt: "Which quantitative outcome should be tested first?",
                    groundedIn: [sourceFileName],
                    options: [
                      {
                        id: "opt-primary",
                        label: "Test the primary quantitative outcome shift",
                        recommended: true,
                      },
                      {
                        id: "opt-summary",
                        label: "Summarize the baseline outcome distribution",
                      },
                    ],
                  },
                ]
              : [],
        };
        await writeFile(path.join(stagingDir, "proposal.json"), `${JSON.stringify(direction, null, 2)}\n`, "utf8");
        return;
      }

      reportProgress("Drafting deterministic v2 data check");
      const tabular = await discoverFirstTabularSource(request.boardFolder);
      if (tabular === undefined) {
        const emptyProposal = {
          overviewSummary: "No tabular CSV or TSV data file was present to run a deterministic data check.",
          checks: [],
          changes: [],
        };
        await writeFile(path.join(stagingDir, "proposal.json"), `${JSON.stringify(emptyProposal, null, 2)}\n`, "utf8");
        return;
      }

      const { checkId, claimId } = await pickFreshIds(request.boardFolder, sequence);
      const scriptsDir = path.join(stagingDir, "scripts");
      await mkdir(scriptsDir, { recursive: true });
      const scriptFile = `scripts/${checkId}.py`;
      await writeFile(path.join(stagingDir, scriptFile), FAKE_DATA_CHECK_SCRIPT, "utf8");

      const checkParams: Record<string, unknown> = {
        input_file: tabular.fileName,
        value_column: tabular.valueColumn,
        delimiter: tabular.delimiter,
        scale: 1.0,
        min_value: -1e9,
        ...(tabular.conditionColumn !== undefined && tabular.groupA !== undefined && tabular.groupB !== undefined
          ? {
              condition_column: tabular.conditionColumn,
              group_a: tabular.groupA,
              group_b: tabular.groupB,
            }
          : {}),
      };

      const design =
        tabular.conditionColumn !== undefined && tabular.groupA !== undefined && tabular.groupB !== undefined
          ? {
              input_csv: tabular.fileName,
              value_column: tabular.valueColumn,
              comparison: {
                kind: "two-group",
                condition_column: tabular.conditionColumn,
                group_a: tabular.groupA,
                group_b: tabular.groupB,
              },
              ...(tabular.unitColumn !== undefined ? { unit_column: tabular.unitColumn } : {}),
              ...(tabular.groupColumns.length > 0 ? { group_columns: tabular.groupColumns } : {}),
              estimand: "mean-difference",
              claimAssertion: "effect",
            }
          : undefined;

      const claimText =
        tabular.conditionColumn !== undefined && tabular.groupA !== undefined && tabular.groupB !== undefined
          ? `In ${tabular.fileName}, ${tabular.valueColumn} shifts by {{${checkId}:effect:+.2f}} between ${tabular.groupA} and ${tabular.groupB} across {{${checkId}:n_rows:,.0f}} observations (scale {{${checkId}:scale:.2f}}).`
          : `In ${tabular.fileName}, mean ${tabular.valueColumn} is {{${checkId}:mean_value:.2f}} across {{${checkId}:n_rows:,.0f}} observations (scale {{${checkId}:scale:.2f}}).`;

      const proposal = {
        answerSummary:
          tabular.conditionColumn !== undefined && tabular.groupA !== undefined && tabular.groupB !== undefined
            ? `In ${tabular.fileName}, ${tabular.valueColumn} shows a measured difference between ${tabular.groupA} and ${tabular.groupB} across the current sample; replication requires an independent dataset.`
            : `In ${tabular.fileName}, ${tabular.valueColumn} was quantified reproducibly across all observed rows; replication requires an independent dataset.`,
        checks: [
          {
            id: checkId,
            kind: "data",
            title: `Quantitative check of ${tabular.valueColumn} in ${tabular.fileName}`,
            role: "primary",
            declaredInputs: [tabular.fileName],
            evidenceSourceKind: "measured",
            ...(tabular.unitColumn !== undefined ? { unitColumn: tabular.unitColumn, unitKind: "global" } : {}),
            scriptFile,
            params: checkParams,
            ...(design !== undefined ? { design } : {}),
          },
        ],
        changes: [
          {
            kind: "add-claim",
            claimId,
            proposedText: claimText,
            proposedEvidence: [{ checkId, role: "primary" }],
            proposedRelevanceRole: "direct",
            reason: `Deterministic primary data check on ${tabular.fileName}.`,
          },
        ],
      };

      await writeFile(path.join(stagingDir, "proposal.json"), `${JSON.stringify(proposal, null, 2)}\n`, "utf8");
    })();

    return {
      done,
      stop: async () => {
        stopped = true;
      },
    };
  }
}

/**
 * In the order the picker lists them; the first is the default of a new project. Each is found by its command on
 * the PATH, unless `commands` names its command by the agent program's name. Antigravity keeps its sign-in in the
 * profile folder `antigravity` of the data folder, by default the folder `antigravity` of the data folder.
 */
export function createAppAgentPrograms(
  isFake: boolean,
  commands: Record<string, string>,
  dataFolder: string,
  antigravityProfile = path.join(dataFolder, "antigravity"),
): AgentProgram[] {
  if (isFake) {
    return [new LocalFakeV2AgentProgram()];
  }
  return [
    new ClaudeCodeConnection(commands[CLAUDE_CODE_NAME] ?? "claude"),
    new CodexConnection(commands[CODEX_NAME] ?? "codex"),
    new AntigravityConnection(commands[ANTIGRAVITY_NAME] ?? "agy", { profileHome: antigravityProfile }),
  ];
}
