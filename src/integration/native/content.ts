import { contentReader, type ContentServices } from '../../../../sdk-typescript/src/content';
import type { ContentHost } from '../types';

/** The optional parts of the Shell's mount context (contracts/content-picker-v1.md and contracts/services/v1.md). */
export interface ContentContext {
  signal: AbortSignal;
  services?: ContentServices;
  content?: {
    pick(pluginId: string, options?: { signal?: AbortSignal }): Promise<{ reference: string; name: string; live: boolean } | null>;
    open(pluginId: string, reference: string): Promise<boolean>;
  };
}

export function contentHost({ services, content, signal }: ContentContext): ContentHost | undefined {
  if (!services || !content) return undefined;
  return { ...contentReader(services, signal), pick: (provider) => content.pick(provider), open: (provider, reference) => content.open(provider, reference) };
}
