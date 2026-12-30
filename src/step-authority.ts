import type { Node as PMNode } from 'prosemirror-model';
import { Step } from 'prosemirror-transform';
import { CONTENT_NODE } from './model/content';
import { SCHEMA_VERSION } from './model/document';
import { schema } from './model/schema';

// The Rust authority passes only JSON. This bundle has no host bindings or module loader.
Object.assign(globalThis, {
  documentSchemaVersion: SCHEMA_VERSION,
  applyDocumentSteps(document: string, steps: string): string {
    const before = schema.nodeFromJSON(JSON.parse(document));
    let doc = before;
    for (const value of JSON.parse(steps)) {
      const result = Step.fromJSON(schema, value).apply(doc);
      if (!result.doc) throw new Error('Invalid document step');
      doc = result.doc;
    }
    doc.check();
    const result = JSON.stringify(doc.toJSON());
    // Whether the steps put in or renewed content of another application, for the audit.
    const contents = (doc: PMNode) => { const found: PMNode[] = []; doc.descendants(node => { if (node.type.name === CONTENT_NODE) found.push(node); }); return found; };
    const known = result.includes(`"${CONTENT_NODE}"`) && contents(before);
    Object.assign(globalThis, { broughtContent: !!known && contents(doc).some(node => !known.some(one => one.eq(node))) });
    return result;
  },
});
