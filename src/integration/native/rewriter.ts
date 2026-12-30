import type { Rewriter } from '../types';
import { assistantInterface, assistantMajor, isAssistantText, type AssistantRequest, type AssistantResult } from '../../../../sdk-typescript/src/text-assistant';

/** The optional parts of the Shell's mount context (contracts/services/v1.md and contracts/text-assistant-v1.md in the platform). */
export interface RewriterContext {
  services?: { providers(interfaceId: string, major: number): Promise<readonly { pluginId: string }[]> };
  textAssistant?: { open(pluginId: string, request: AssistantRequest): Promise<AssistantResult | null> };
}

/** The assistant of the application that the organization has selected. Documents names no model and calls no operation of it. */
export function rewriter({ services, textAssistant }: RewriterContext): Rewriter | undefined {
  if (!services || !textAssistant) return undefined;
  let provider: string | undefined;
  return {
    async available() {
      provider = (await services.providers(assistantInterface, assistantMajor))[0]?.pluginId;
      return !!provider;
    },
    // Nothing is awaited before the Shell is called, because it checks that the member has just clicked.
    async rewrite(text) {
      if (!provider) throw new Error('No assistant');
      const result = await textAssistant.open(provider, { text, use: 'replace' });
      if (result && !isAssistantText(result.text)) throw new TypeError('The assistant gave no text');
      return result && result.text;
    },
  };
}
