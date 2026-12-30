import { DOMParser as PMDOMParser, type ParseOptions } from 'prosemirror-model';
import { schema } from '../model/schema';

/**
 * Under the policy of the workspace, Chromium leaves the style of parsed markup empty, and cut and pasted text would lose
 * its formatting. The same declarations are allowed when a script sets them. The markup is in a document of its own, which
 * loads and shows nothing.
 */
function applyStyles(root: ParentNode) {
  for (const element of root.querySelectorAll<HTMLElement>('[style]')) {
    if (!element.style.length) element.style.cssText = element.getAttribute('style')!;
  }
  // The background of a cell is an attribute of the cell. As a style it would also mark the text in it.
  for (const cell of root.querySelectorAll<HTMLElement>('td,th')) {
    if (cell.style.backgroundColor) cell.dataset.background = cell.style.backgroundColor;
    cell.style.removeProperty('background-color');
  }
}

class StyledParser extends PMDOMParser {
  parse(dom: Node, options?: ParseOptions) {
    applyStyles(dom as unknown as ParentNode);
    return super.parse(dom, options);
  }
  parseSlice(dom: Node, options?: ParseOptions) {
    applyStyles(dom as unknown as ParentNode);
    return super.parseSlice(dom, options);
  }
}

/** Reads foreign markup with its formatting. */
export const styledParser = new StyledParser(schema, PMDOMParser.fromSchema(schema).rules);
