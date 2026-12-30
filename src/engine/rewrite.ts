/** Replacing one passage of text with a new wording that comes from outside the document (PRD 0103). */
import { AllSelection, TextSelection, type Command, type EditorState } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import type { Mappable } from 'prosemirror-transform';
import { schema } from '../model/schema';
import { isAssistantText } from '../../../sdk-typescript/src/text-assistant';

export interface Passage { from: number; to: number; text: string; /** Whether a part has formatting that the rest does not have. */ mixed: boolean }

/** The selected text without the spaces around it, or why it cannot be replaced as one text. */
export function selectedPassage(state: EditorState): Passage | string {
  const { selection } = state;
  const parts: { node: PMNode; parent: PMNode | null; from: number; to: number }[] = [];
  if (selection instanceof TextSelection || selection instanceof AllSelection)
    state.doc.nodesBetween(selection.from, selection.to, (node, pos, parent) => {
      if (node.isText) parts.push({ node, parent, from: Math.max(pos, selection.from), to: Math.min(pos + node.nodeSize, selection.to) });
    });
  const first = parts[0], last = parts.at(-1);
  // A selection of a whole paragraph can end at the start of the next one, which has no part in it.
  if (!first || parts.some(({ parent }) => parent !== first.parent)) return 'Select text within one paragraph to rewrite it.';
  if (parts.some(({ from }, i) => i > 0 && from !== parts[i - 1].to)) return 'Select text without pictures and line breaks to rewrite it.';
  if (parts.some(({ node }) => schema.marks.reviewChange.isInSet(node.marks))) return 'Accept or reject the pending changes in this text before you rewrite it.';
  const whole = state.doc.textBetween(first.from, last!.to);
  const from = first.from + whole.length - whole.trimStart().length;
  const text = passageText(whole);
  if (!text) return 'Select text within one paragraph to rewrite it.';
  // Nothing but its length can be wrong with it now.
  if (!isAssistantText(text)) return 'This text is too long to rewrite. Select a smaller part.';
  return { from, to: from + whole.trim().length, text, mixed: parts.some(({ node }) => !node.sameMarkup(first.node)) };
}

/** A place that moves with the edits of others. */
export interface Kept<T> { map(mapping: Mappable): Kept<T>; resolve(doc: PMNode): T }

/** Where the passage is now. Null once anybody has changed something in it. Text that is added before or after it does not count. */
export function keptPassage(doc: PMNode, from: number, to: number): Kept<{ from: number; to: number } | null> {
  const original = doc.slice(from, to).content;
  const at = (from: number, to: number): Kept<{ from: number; to: number } | null> => ({
    map: (mapping) => at(mapping.map(from, 1), mapping.map(to, -1)),
    resolve: (doc) => (from < to && doc.slice(from, to).content.eq(original) ? { from, to } : null),
  });
  return at(from, to);
}

/** Text of one paragraph as the assistant takes it, and its answer as the document takes it. */
export const passageText = (answer: string) => answer.replace(/\s*[\t\n\v\f\r\p{Zl}\p{Zp}]+\s*/gu, ' ').replace(/[\p{Cc}\p{Cs}]/gu, '').trim();

/** The new text gets the formatting that the whole passage had. */
export const replacePassage = (from: number, to: number, text: string): Command => (state, dispatch) => {
  let marks: PMNode['marks'] | undefined;
  state.doc.nodesBetween(from, to, (node) => { if (node.isText) marks = marks ? marks.filter((mark) => mark.isInSet(node.marks)) : node.marks; });
  dispatch?.(state.tr.replaceWith(from, to, schema.text(text, marks)).scrollIntoView());
  return true;
};
