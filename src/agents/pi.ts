import { NotImplementedError } from '../core/errors.js';
import { assertToolPolicy } from './provider.js';
import type { AgentCapabilities, AgentProvider, AgentRunInput, AgentTurn, AgentRunOutput } from './provider.js';

/** Phase-2 placeholder. Satisfies AgentProvider so it slots in later without refactor. */
export class PiProvider implements AgentProvider {
  readonly name = 'pi';
  readonly capabilities: AgentCapabilities = { systemPrompt: 'native', resume: false };

  async *run(input: AgentRunInput): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
    assertToolPolicy(this.name, input.toolPolicy, ['full']);
    throw new NotImplementedError('Pi provider is a Phase 2 stub');
  }
}
