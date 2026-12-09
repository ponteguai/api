/**
 * Read-only diagnostics.   pnpm doctor [--json] [--llm]
 *
 * Prints PASS / WARN / FAIL (or SKIP) per check and exits 1 when anything FAILs. It never prints secrets, never writes to
 * the database and only makes harmless reads against third parties. `--llm` additionally makes one tiny (paid) model call.
 * Run it with the same environment as the API, e.g. from the container: node dist/cli/doctor.js
 */
import { buildChecks, type DoctorDeps, type DoctorOptions } from './doctor-checks';
import { realDeps } from './doctor-deps';
import { createRedactor, formatReport, runChecks, type DoctorReport } from './doctor-report';

export function parseDoctorArguments(argv: string[]): { json: boolean; llm: boolean; help: boolean } {
  const parsed = { json: false, llm: false, help: false };
  for (const arg of argv) {
    if (arg === '--json') parsed.json = true;
    else if (arg === '--llm') parsed.llm = true;
    else if (arg === '--help' || arg === '-h') parsed.help = true;
    else throw new Error(`Unknown argument: ${arg} (use --json, --llm or --help)`);
  }
  return parsed;
}

export async function runDoctor(deps: DoctorDeps, options: DoctorOptions): Promise<DoctorReport> {
  const { checks, close } = buildChecks(deps, options);
  try {
    return await runChecks(checks, createRedactor(deps.source));
  } finally {
    await close();
  }
}

async function main(): Promise<number> {
  const args = parseDoctorArguments(process.argv.slice(2));
  if (args.help) {
    console.log('pnpm doctor [--json] [--llm]\n  --json  machine-readable output\n  --llm   also make one real (paid) model call');
    return 0;
  }
  const report = await runDoctor(realDeps(), { llm: args.llm });
  console.log(args.json ? JSON.stringify(report, null, 2) : formatReport(report));
  return report.ok ? 0 : 1;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : 'doctor failed');
      process.exit(2);
    },
  );
}
