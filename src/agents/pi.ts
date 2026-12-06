import { NotImplementedError } from '../core/errors.js';
import { assertToolPolicy } from './provider.js';
import type { AgentProvider, AgentRunInput, AgentTurn, AgentRunOutput } from './provider.js';

/** Phase-2 placeholder. Satisfies AgentProvider so it slots in later without refactor. */
export class PiProvider implements AgentProvider {
  readonly name = 'pi';

  async *run(input: AgentRunInput): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
    assertToolPolicy(this.name, input.toolPolicy, ['full']);
    throw new NotImplementedError('Pi provider is a Phase 2 stub');
  }
}
