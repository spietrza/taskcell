import type { BenchmarkCorpus } from '../benchmark.js';

/**
 * The fixed cross-repository benchmark: real upstream fixes, each replayed from the commit before the fix.
 * Bump `version` whenever a task is added, removed or edited; the report carries both it and the content hash.
 * The acceptance check is the fix commit's own test file, run with `node --test` after the agent's change.
 */
export const BENCHMARK_CORPUS: BenchmarkCorpus = {
  version: '2026.12.1',
  tasks: [
    {
      id: 'camelcase-capitalize-after-number-undefined',
      repo: 'sindresorhus/camelcase',
      baseCommit: 'd0ca7964bc995909bc2b8b2ef2d47eb19b0beb29',
      issue: 'Passing `capitalizeAfterNumber: undefined` in the options to `camelCase()` does not use the default (`true`): `camelCase(\'foo2bar\', {capitalizeAfterNumber: undefined})` should return `foo2Bar`. An explicit `undefined` option must mean the default.',
      acceptance: { fixCommit: '6b271bd43045a6c6f71e815bb7bf24f964767c46', testFile: 'test.js' },
    },
    {
      id: 'slugify-emoji-combining-marks',
      repo: 'sindresorhus/slugify',
      baseCommit: 'f797b6e378a4a80536edbd0967ac0858099bc324',
      issue: 'With `transliterate: false`, discarding an emoji leaves its invisible variation selector behind: `slugify(\'☀️\', {transliterate: false})` should return an empty string, and `slugify(\'Hello ❤️ world\', {transliterate: false})` should return `hello-world`. Combining marks that follow a removed character must be removed with it (also in `slugifyWithCounter()`), but kept when the character is in `preserveCharacters`.',
      acceptance: { fixCommit: '8b71983f3eb8cb111ee86828439293bc5cadd373', testFile: 'test.js', testNamePattern: 'discarded emoji do not leave combining marks behind' },
      install: 'npm install --ignore-scripts --no-audit --no-fund',
    },
  ],
};
