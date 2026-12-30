/** What the applications behind inserted content (PRD 0101) offer this member now. One for each editor. */
import { ContentError, type Content, type ContentProblem, type ContentProvider } from '../../../sdk-typescript/src/content';
import type { InsertedContent } from '../model/content';
import type { ContentHost } from '../integration/types';

export type Reading = Content | ContentProblem | 'LOADING';
export const isContent = (reading: Reading): reading is Content => typeof reading !== 'string';

const key = ({ provider, reference }: Pick<InsertedContent, 'provider' | 'reference'>) => provider + ' ' + reference;

export class ContentSources {
  /** The applications that offer content. Undefined while that is unknown. */
  offered: readonly ContentProvider[] | undefined;
  private finding: Promise<void> | undefined;
  private readings = new Map<string, Reading>();
  private listeners = new Set<() => void>();

  constructor(private host?: ContentHost) { if (!host) this.offered = []; }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private changed() { for (const listener of [...this.listeners]) listener(); }

  /** Asks again which applications there are. If that fails, the last answer stays. */
  find(): Promise<void> {
    if (!this.host) return Promise.resolve();
    return this.finding ??= this.host.providers().then((offered) => { this.offered = offered; this.changed(); }, () => {})
      .finally(() => { this.finding = undefined; });
  }

  /** Whether the source can be used now. Undefined while that is unknown. */
  available(provider: string): boolean | undefined {
    if (!this.offered) void this.find();
    return this.offered?.some((one) => one.pluginId === provider);
  }

  /** What a live element shows. The first call reads it. */
  reading(element: InsertedContent): Reading {
    const known = this.readings.get(key(element));
    if (known) return known;
    void this.refresh(element);
    return 'LOADING';
  }

  async refresh(element: Pick<InsertedContent, 'provider' | 'reference'>): Promise<Reading> {
    const { readings } = this;
    const id = key(element);
    if (!readings.has(id)) readings.set(id, 'LOADING');
    const reading = await this.read(element);
    // Not after another document has been opened.
    if (readings === this.readings) { readings.set(id, reading); this.changed(); }
    return reading;
  }

  /** Reads with this member's access, without a change of what is shown. */
  async read({ provider, reference }: Pick<InsertedContent, 'provider' | 'reference'>): Promise<Reading> {
    if (!this.host) return 'MISSING';
    await this.find();
    if (this.offered && this.available(provider) === false) return 'MISSING';
    try {
      return await this.host.read(provider, reference);
    } catch (error) {
      return error instanceof ContentError ? error.problem : 'FAILED';
    }
  }

  /** Another document is open. Nothing of the old one stays. */
  clear() {
    this.readings = new Map();
    void this.find();
  }
}

const problems: Record<ContentProblem | 'LOADING', string> = {
  LOADING: 'Loading…',
  UNAVAILABLE: 'You do not have access.',
  NOT_CURRENT: 'The newest values are not available yet.',
  TOO_LARGE: 'It is too large to be shown here.',
  MISSING: 'The source is not available.',
  FAILED: 'It could not be loaded.',
};
/** The text in place of live content. It names nothing that the source holds. */
export const readingText = (source: string, reading: ContentProblem | 'LOADING') => `Live content from ${source}. ${problems[reading]}`;
export const problemText = (reading: ContentProblem | 'LOADING') => problems[reading];

const time = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
/** From when the values are. */
export const asOf = ({ takenAt, outdated }: { takenAt: string; outdated: boolean }) => `as of ${time(takenAt)}${outdated ? ', the source has changed since' : ''}`;
