// Writes a small table with invented content: the growth curves behind the tiny paper, the optical density
// of three cultures of each strain every half hour. Its doubling times and lag phases are those of the
// tiny paper, so Figure 1 of the tiny paper can be recreated from it. The real-run test uses it as a source.

import { writeFile } from "node:fs/promises";

const STRAINS = [
  { name: "A", doublingMinutes: 42, lagHours: 1.5 },
  { name: "B", doublingMinutes: 51, lagHours: 2.0 },
  { name: "C", doublingMinutes: 60, lagHours: 3.5 },
] as const;

const CULTURES = [1, 2, 3];
const HOURS = Array.from({ length: 21 }, (_, index) => index * 0.5);
const START_OD = 0.05;
const MAX_OD = 1.6;
/** How far a measurement may lie from the curve, as a fraction of it. */
const NOISE = 0.04;

export async function writeTinyTable(filePath: string): Promise<void> {
  const nextNoise = createNoise(20261209);
  const rows = STRAINS.flatMap((strain) =>
    CULTURES.flatMap((culture) =>
      HOURS.map((hour) => {
        const od = growthCurve(hour, strain.lagHours, strain.doublingMinutes / 60) * (1 + NOISE * nextNoise());
        return [strain.name, culture, hour.toFixed(1), od.toFixed(3)].join(",");
      }),
    ),
  );
  await writeFile(filePath, ["strain,culture,time_h,od600", ...rows].join("\n") + "\n");
}

/**
 * Exponential growth that starts after the lag phase and doubles every `doublingHours`, bending smoothly
 * into the plateau at MAX_OD only near it, so that the doubling time can be read off the curve below about 0.8.
 */
function growthCurve(hour: number, lagHours: number, doublingHours: number): number {
  const exponential = START_OD * 2 ** (Math.max(hour - lagHours, 0) / doublingHours);
  return exponential / (1 + (exponential / MAX_OD) ** 4) ** (1 / 4);
}

/** Numbers between -1 and 1 from a fixed seed, so that the table is the same every time. */
export function createNoise(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return (state / 2 ** 31) * 2 - 1;
  };
}
