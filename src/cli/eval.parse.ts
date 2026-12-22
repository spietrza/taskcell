import { parseAblationStages } from '../evals/ablation.js';
import type { AblationStage } from '../evals/ablation.js';
import { fail, parseLimit, parseMaxDrop } from './flags.js';
import type { ParseCtx } from './flags.js';
import type { Command } from './args.js';

/** Parse `eval`'s flags into its command; the generic checks (parseCli) have already run. */
export function parseEvalCommand(ctx: ParseCtx): Command {
  const { values, repoPath } = ctx;
  const limit = parseLimit(values.limit);
  const benchSample = parseLimit(values['bench-sample']);
  const maxDrop = parseMaxDrop(values['max-drop']);
  let ablate: AblationStage[] | undefined;
  if (typeof values.ablate === 'string') {
    if (values.agentic !== true) return fail('--ablate needs --agentic.');
    try {
      ablate = parseAblationStages(values.ablate);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }
  return {
    kind: 'eval',
    json: values.json === true,
    ...(typeof values['judge-model'] === 'string' ? { judgeModel: values['judge-model'] } : {}),
    ...(typeof values['produce-model'] === 'string' ? { produceModel: values['produce-model'] } : {}),
    suggest: values.suggest === true,
    ...(values.agentic === true ? { agentic: true } : {}),
    ...(ablate !== undefined ? { ablate } : {}),
    ...(values['reviewer-bench'] === true ? { reviewerBench: true } : {}),
    ...(benchSample !== undefined ? { benchSample } : {}),
    ...(typeof values['bench-models'] === 'string' ? { benchModels: values['bench-models'] } : {}),
    ...(typeof values['bench-dataset'] === 'string' ? { benchDataset: values['bench-dataset'] } : {}),
    ...(values.benchmark === true ? { benchmark: true } : {}),
    ...(values['bench-validate'] === true ? { benchValidate: true } : {}),
    ...(typeof values['bench-corpus'] === 'string' ? { benchCorpus: values['bench-corpus'] } : {}),
    repoPath,
    ...(limit !== undefined ? { limit } : {}),
    ...(typeof values.out === 'string' ? { out: values.out } : {}),
    ...(typeof values['github-repo'] === 'string' ? { githubRepo: values['github-repo'] } : {}),
    ...(typeof values.since === 'string' ? { since: values.since } : {}),
    ...(values.markdown === true ? { markdown: true } : {}),
    ...(typeof values.baseline === 'string' ? { baseline: values.baseline } : {}),
    ...(maxDrop !== undefined ? { maxDrop } : {}),
    allowCorpusChange: values['allow-corpus-change'] === true,
    saveBaseline: values['save-baseline'] === true,
    ...(typeof values.branch === 'string' ? { branch: values.branch } : {}),
  };
}
