// Runs the unit tests with Node's built-in coverage (text table on stdout + coverage/lcov.info).
// Thresholds are opt-in so local runs never fail on them; CI sets them:
//   COVERAGE_MIN_LINES / COVERAGE_MIN_BRANCHES / COVERAGE_MIN_FUNCTIONS (percent, 0-100)
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';

mkdirSync('coverage', { recursive: true });

const args = [
  '--import', 'tsx',
  '--test',
  '--experimental-test-coverage',
  '--test-coverage-exclude=**/*.test.ts',
  '--test-coverage-exclude=**/testing/**',
  '--test-reporter=spec', '--test-reporter-destination=stdout',
  '--test-reporter=lcov', '--test-reporter-destination=coverage/lcov.info',
];
for (const [flag, name] of [['lines', 'COVERAGE_MIN_LINES'], ['branches', 'COVERAGE_MIN_BRANCHES'], ['functions', 'COVERAGE_MIN_FUNCTIONS']]) {
  const value = process.env[name];
  if (!value) continue;
  if (!/^\d{1,3}(\.\d+)?$/.test(value) || Number(value) > 100) {
    console.error(`${name} must be a percentage between 0 and 100`);
    process.exit(2);
  }
  args.push(`--test-coverage-${flag}=${value}`);
}
args.push('src/**/*.test.ts');

const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
