const MIN_BRANCH_COVERAGE = 85;
const TARGET_SUFFIXES = [
  '_shared/runtime.ts',
  'generate-plan/handler.ts',
  'stripe-billing/handler.ts',
  'stripe-webhook/handler.ts',
  'delete-account/handler.ts',
];

const lcovPath = 'supabase/functions/.cov/lcov.info';
let lcovText = '';
try {
  lcovText = await Deno.readTextFile(lcovPath);
} catch {
  // Fallback: generate lcov from .cov directory if not already emitted
  const gen = new Deno.Command(Deno.execPath(), {
    args: ['coverage', 'supabase/functions/.cov', '--lcov', `--output=${lcovPath}`],
    stdout: 'piped',
    stderr: 'piped',
  });
  const res = await gen.output();
  if (res.code !== 0) {
    console.error(new TextDecoder().decode(res.stderr));
    Deno.exit(res.code);
  }
  lcovText = await Deno.readTextFile(lcovPath);
}

interface FileStats {
  brFound: number;
  brHit: number;
  lf: number;
  lh: number;
}

const statsBySuffix = new Map<string, FileStats>();
let activeSuffix: string | null = null;

for (const rawLine of lcovText.split(/\r?\n/)) {
  const line = rawLine.trim();
  if (line.startsWith('SF:')) {
    const normalized = line.slice(3).replace(/\\/g, '/');
    activeSuffix = TARGET_SUFFIXES.find((s) => normalized.endsWith(s)) ?? null;
    if (activeSuffix && !statsBySuffix.has(activeSuffix)) {
      statsBySuffix.set(activeSuffix, { brFound: 0, brHit: 0, lf: 0, lh: 0 });
    }
    continue;
  }
  if (!activeSuffix) continue;
  const stats = statsBySuffix.get(activeSuffix)!;
  if (line.startsWith('BRF:')) {
    stats.brFound += Number(line.slice(4));
  } else if (line.startsWith('BRH:')) {
    stats.brHit += Number(line.slice(4));
  } else if (line.startsWith('LF:')) {
    stats.lf += Number(line.slice(3));
  } else if (line.startsWith('LH:')) {
    stats.lh += Number(line.slice(3));
  } else if (line === 'end_of_record') {
    activeSuffix = null;
  }
}

const failures: string[] = [];
for (const suffix of TARGET_SUFFIXES) {
  const stats = statsBySuffix.get(suffix);
  if (!stats) {
    failures.push(`Missing LCOV record for ${suffix}`);
    continue;
  }
  const branchPct =
    stats.brFound > 0 ? Math.round((stats.brHit / stats.brFound) * 1000) / 10 : 100;
  const linePct = stats.lf > 0 ? Math.round((stats.lh / stats.lf) * 1000) / 10 : 100;
  console.log(`[coverage] ${suffix}: branch=${branchPct}% (${stats.brHit}/${stats.brFound}) line=${linePct}%`);
  if (branchPct < MIN_BRANCH_COVERAGE) {
    failures.push(`${suffix} branch coverage ${branchPct}% < ${MIN_BRANCH_COVERAGE}%`);
  }
}

if (failures.length > 0) {
  console.error('Coverage threshold check FAILED:\n' + failures.join('\n'));
  Deno.exit(1);
}
console.log(`All ${TARGET_SUFFIXES.length} Edge handler modules passed >= ${MIN_BRANCH_COVERAGE}% branch coverage.`);
