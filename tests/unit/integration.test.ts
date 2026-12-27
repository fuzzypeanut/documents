import { decideChanges, pendingChanges, reviewTransaction } from '../../src/engine/review';
import { describe, expect, it } from 'vitest';
import { EditorState } from 'prosemirror-state';
import { collab, getVersion, receiveTransaction, sendableSteps } from 'prosemirror-collab';
import { Step } from 'prosemirror-transform';
import { MemoryStore } from '../../src/integration/local/kv';
import { createLocalServices, MemoryCollabAuthority } from '../../src/integration/local/adapters';
import { nativeFormat, htmlFormat, textFormat, markdownFormat, docToPlainText } from '../../src/integration/local/formats';
import { createStoredDocument, docFromJSON, docToJSON } from '../../src/model/document';
import { sampleReport } from '../../src/model/samples';
import { schema } from '../../src/model/schema';

const services = () => createLocalServices(new MemoryStore());

describe('local persistence adapters', () => {
  it('saves, lists, loads and removes documents', async () => {
    const s = services();
    const a = createStoredDocument('Alpha');
    const b = { ...createStoredDocument('Beta'), updatedAt: Date.now() + 10 };
    await s.documents.save(a);
    await s.documents.save(b);
    expect((await s.documents.list()).map((d) => d.title)).toEqual(['Beta', 'Alpha']);
    expect((await s.documents.load(a.id))!.title).toBe('Alpha');
    await s.documents.remove(a.id);
    expect(await s.documents.load(a.id)).toBeNull();
  });

  it('keeps revisions newest first and renames them', async () => {
    const s = services();
    const content = docToJSON(docFromJSON(sampleReport().content));
    const r1 = await s.revisions.create('d1', { title: 'T', content, auto: true, author: s.user });
    await new Promise((r) => setTimeout(r, 5));
    const r2 = await s.revisions.create('d1', { title: 'T', content, auto: false, name: 'Draft 1', author: s.user });
    const list = await s.revisions.list('d1');
    expect(list.map((r) => r.id)).toEqual([r2.id, r1.id]);
    await s.revisions.rename(r1.id, 'First');
    expect((await s.revisions.get(r1.id))!.name).toBe('First');
    expect((await s.revisions.get(r1.id))!.content).toEqual(content);
  });

  it('stores comment threads per document', async () => {
    const s = services();
    const [thread] = sampleReport().comments;
    await s.comments.saveThread('d1', thread);
    await s.comments.saveThread('d1', { ...thread, resolved: true });
    expect(await s.comments.list('d1')).toHaveLength(1);
    expect((await s.comments.list('d1'))[0].resolved).toBe(true);
    expect(await s.comments.list('d2')).toHaveLength(0);
    await s.comments.deleteThread('d1', thread.id);
    expect(await s.comments.list('d1')).toHaveLength(0);
  });

  it('records sharing settings and derives roles', async () => {
    const s = services();
    expect(await s.sharing.roleOf('d1', s.user)).toBe('owner');
    const guest = { id: 'g', name: 'Guest', email: 'guest@example.com' };
    expect(await s.sharing.roleOf('d1', guest)).toBe('viewer');
    const settings = await s.sharing.get('d1');
    await s.sharing.update('d1', { ...settings, entries: [{ email: 'GUEST@example.com', role: 'commenter' }, { email: 'guest@example.com', role: 'editor' }] });
    expect((await s.sharing.get('d1')).entries).toHaveLength(1);
    expect(await s.sharing.roleOf('d1', guest)).toBe('commenter');
    expect(s.sharing.linkFor('d1')).toContain('#doc=d1');
  });
});

describe('import and export formats', () => {
  const sample = sampleReport();
  const d = docFromJSON(sample.content);

  it('round-trips the native format including comments', async () => {
    const blob = await nativeFormat.export!({ title: sample.title, doc: d, comments: sample.comments });
    const back = await nativeFormat.import!(blob, 'x.fpdoc');
    expect(back.title).toBe(sample.title);
    expect(docFromJSON(back.content).eq(d)).toBe(true);
    expect(back.comments).toHaveLength(1);
  });

  it('exports HTML that re-imports with structure intact', async () => {
    const blob = await htmlFormat.export!({ title: sample.title, doc: d, comments: [] });
    const html = await blob.text();
    expect(html).toContain('@page{size:612pt 792pt');
    expect(html).not.toContain('data-comment-id');
    const back = docFromJSON((await htmlFormat.import!(new Blob([html]), 'report.html')).content);
    const types = new Set<string>();
    back.descendants((n) => void types.add(n.type.name));
    for (const t of ['table', 'bullet_list', 'ordered_list', 'image', 'page_break']) expect(types).toContain(t);
    expect(back.firstChild!.attrs.style).toBe('title');
  });

  it('exports plain text and Markdown', async () => {
    const text = docToPlainText(d);
    expect(text).toContain('Quarterly Operations Review');
    expect(text).toContain('• ');
    expect(text).toContain('[x] Agree retention policy');
    const md = await (await markdownFormat.export!({ title: '', doc: d, comments: [] })).text();
    expect(md).toContain('# Quarterly Operations Review');
    expect(md).toContain('## Summary');
    expect(md).toContain('| Region | Editors | Change | Notes |');
    expect(md).toContain('**Documents**');
  });

  it('imports plain text as paragraphs', async () => {
    const r = await textFormat.import!(new Blob(['One\r\nTwo\n\nThree']), 'notes.txt');
    const back = docFromJSON(r.content);
    expect(back.childCount).toBe(4);
    expect(r.title).toBe('notes');
  });
});

describe('collaboration authority', () => {
  it('rebases independent tracked insertions and propagates a peer decision', async () => {
    const authority = new MemoryCollabAuthority();
    const { doc, version } = await authority.snapshot('review');
    const base = docFromJSON(doc);
    let a = EditorState.create({ doc: base, plugins: [collab({ version, clientID: 'a' })] });
    let b = EditorState.create({ doc: base, plugins: [collab({ version, clientID: 'b' })] });
    a = a.apply(reviewTransaction(a, a.tr.insertText('Alpha',1), 'suggesting','a')!);
    b = b.apply(reviewTransaction(b, b.tr.insertText('Beta',1), 'suggesting','b')!);
    const sync = async (state: EditorState) => {
      for (let i=0;i<5;i++) {
        const updates=await authority.stepsSince('review',getVersion(state));
        if (updates.steps.length) {
          const tr=receiveTransaction(state,updates.steps.map(step=>Step.fromJSON(schema,step)),updates.clientIDs);
          state=state.apply(reviewTransaction(state,tr,'suggesting','local-observer')!);
        }
        const next=sendableSteps(state);
        if (!next) return state;
        await authority.push('review',next.version,next.steps.map(step=>step.toJSON()),next.clientID);
      }
      throw new Error('Review clients did not converge');
    };
    a=await sync(a);
    b=await sync(b);
    a=await sync(a);
    expect(a.doc.eq(b.doc)).toBe(true);
    const changes=pendingChanges(a.doc);
    expect(changes.map(item=>item.change.actor).sort()).toEqual(['a','b']);
    b=b.apply(decideChanges(b,false,changes.find(item=>item.change.actor==='a')!.change.id)!);
    b=await sync(b);
    a=await sync(a);
    expect(a.doc.eq(b.doc)).toBe(true);
    expect(a.doc.textContent).toBe('Beta');
    expect(pendingChanges(a.doc).map(item=>item.change.actor)).toEqual(['b']);
  });

  it('converges a paragraph and page decision with a peer edit, then a peer rejection', async () => {
    const authority = new MemoryCollabAuthority();
    const { doc, version } = await authority.snapshot('structure');
    const base = docFromJSON(doc);
    const client = (clientID: string) => EditorState.create({ doc: base, plugins: [collab({ version, clientID })] });
    let a = client('a'), b = client('b');
    const sync = async (state: EditorState) => {
      for (let round = 0; round < 5; round++) {
        const updates = await authority.stepsSince('structure', getVersion(state));
        if (updates.steps.length) state = state.apply(receiveTransaction(state, updates.steps.map(step => Step.fromJSON(schema, step)), updates.clientIDs));
        const next = sendableSteps(state);
        if (!next) return state;
        await authority.push('structure', next.version, JSON.parse(JSON.stringify(next.steps)), next.clientID);
      }
      throw new Error('Review clients did not converge');
    };
    const page = { ...base.attrs.page, size: 'a4' };
    a = a.apply(reviewTransaction(a, a.tr.setNodeMarkup(0, undefined, { ...a.doc.firstChild!.attrs, align: 'center' }), 'suggesting', 'a')!);
    a = a.apply(reviewTransaction(a, a.tr.setDocAttribute('page', page), 'suggesting', 'a')!);
    b = b.apply(reviewTransaction(b, b.tr.insertText('Peer text', 1), 'editing', 'b')!);
    a = await sync(a); b = await sync(b); a = await sync(a);
    expect(a.doc.eq(b.doc)).toBe(true);
    expect(pendingChanges(b.doc).map(entry => entry.ranges[0].scope)).toEqual(['page', 'paragraph']);
    b = await sync(b.apply(decideChanges(b, false)!));
    a = await sync(a);
    expect(a.doc.eq(b.doc)).toBe(true);
    expect(a.doc.attrs.page).toEqual(base.attrs.page);
    expect(a.doc.firstChild!.attrs.align).toBeNull();
    expect(a.doc.textContent).toBe('Peer text');
  });

  it('converges two clients editing concurrently', async () => {
    const authority = new MemoryCollabAuthority();
    const { doc, version } = await authority.snapshot('d');
    const base = docFromJSON(doc);
    let a = EditorState.create({ doc: base, plugins: [collab({ version, clientID: 'a' })] });
    let b = EditorState.create({ doc: base, plugins: [collab({ version, clientID: 'b' })] });
    a = a.apply(a.tr.insertText('Hello ', 1));
    b = b.apply(b.tr.insertText('world', 1));
    const sync = async (st: EditorState) => {
      for (let i = 0; i < 5; i++) {
        const pulled = await authority.stepsSince('d', getVersion(st));
        if (pulled.steps.length) st = st.apply(receiveTransaction(st, pulled.steps.map((s) => Step.fromJSON(schema, s)), pulled.clientIDs));
        const send = sendableSteps(st);
        if (!send) return st;
        await authority.push('d', send.version, send.steps.map((s) => s.toJSON()), send.clientID);
      }
      return st;
    };
    a = await sync(a);
    b = await sync(b);
    a = await sync(a);
    expect(a.doc.textContent).toBe(b.doc.textContent);
    expect(a.doc.textContent.length).toBe('Hello world'.length);
    expect((await authority.snapshot('d')).version).toBe(getVersion(a));
  });
});

describe('untrusted document boundaries', () => {
  it('rejects unsupported native versions and invalid page colors', async () => {
    const bundle = { format: 'fuzzypeanut-document', formatVersion: 1, title: 'Draft',
      content: { type: 'doc', attrs: { page: { color: 'invalid;color' } }, content: [{ type: 'paragraph' }] } };
    await expect(nativeFormat.import!(new Blob([JSON.stringify(bundle)]), 'draft.fpdoc')).rejects.toThrow('Invalid page setup');
    await expect(nativeFormat.import!(new Blob([JSON.stringify({ ...bundle, formatVersion: 2 })]), 'draft.fpdoc')).rejects.toThrow();
  });

  it('removes remote images from HTML imports and rejects remote native images', async () => {
    const html = new Blob(['<p>Before<img src="https://example.invalid/photo.png" alt="linked">After</p>']);
    const imported = await htmlFormat.import!(html, 'sample.html');
    expect(JSON.stringify(imported.content)).not.toContain('example.invalid');
    expect(JSON.stringify(imported.content)).toContain('BeforeAfter');
    const bundle = { format: 'fuzzypeanut-document', formatVersion: 1, title: 'Draft',
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'image', attrs: { src: 'https://example.invalid/photo.png' } }] }] } };
    await expect(nativeFormat.import!(new Blob([JSON.stringify(bundle)]), 'draft.fpdoc')).rejects.toThrow('Unsupported image source');
  });
});

describe('formatting and structural decisions',()=>{
  const start=()=>EditorState.create({doc:schema.node('doc',null,
    [schema.node('paragraph',null,[schema.text('abcd',[schema.marks.italic.create()])])])});
  it('restores the prior formatting or retains the new marks without deleting text',()=>{
    const state=start();
    const edit=state.tr.removeMark(1,3,schema.marks.italic).addMark(1,3,schema.marks.bold.create());
    const pending=state.apply(reviewTransaction(state,edit,'suggesting','actor')!);
    expect(pendingChanges(pending.doc)).toHaveLength(1);
    expect(pending.apply(decideChanges(pending,false)!).doc.eq(state.doc)).toBe(true);
    const accepted=pending.apply(decideChanges(pending,true)!);
    expect(accepted.doc.textContent).toBe('abcd');
    expect(accepted.doc.firstChild!.firstChild!.marks.map(m=>m.type.name)).toEqual(['bold']);
  });
  it('tracks a row insertion with its text and preserves one ordinary row',()=>{
    const row=schema.node('table_row',null,[schema.node('table_cell',null,[schema.node('paragraph')])]);
    const state=EditorState.create({doc:schema.node('doc',null,[schema.node('table',null,[row])])});
    const proposed=state.apply(reviewTransaction(state,state.tr.insert(1,row),'suggesting','actor')!);
    const typed=proposed.apply(reviewTransaction(proposed,proposed.tr.insertText('Row',4),'suggesting','actor')!);
    expect(pendingChanges(typed.doc)).toHaveLength(1);
    expect(typed.apply(decideChanges(typed,false)!).doc.eq(state.doc)).toBe(true);
    const accepted=typed.apply(decideChanges(typed,true)!);
    expect(accepted.doc.textContent).toBe('Row');
    const remove=accepted.tr.delete(1,1+accepted.doc.firstChild!.firstChild!.nodeSize);
    const deletion=accepted.apply(reviewTransaction(accepted,remove,'suggesting','actor')!);
    expect(deletion.apply(decideChanges(deletion,true)!).doc.eq(state.doc)).toBe(true);
    expect(deletion.apply(decideChanges(deletion,false)!).doc.eq(accepted.doc)).toBe(true);
    expect(reviewTransaction(state,state.tr.delete(1,1+row.nodeSize),'suggesting','actor')).toBeNull();
  });
  it('accepts and rejects both paragraph splits and joins',()=>{
    const state=start();
    const split=state.apply(reviewTransaction(state,state.tr.split(3),'suggesting','actor')!);
    expect(pendingChanges(split.doc)[0].ranges[0].scope).toBe('break');
    expect(split.apply(decideChanges(split,false)!).doc.eq(state.doc)).toBe(true);
    const accepted=split.apply(decideChanges(split,true)!);
    expect(accepted.doc.childCount).toBe(2);
    const joined=accepted.apply(reviewTransaction(accepted,accepted.tr.join(4),'suggesting','actor')!);
    expect(joined.apply(decideChanges(joined,true)!).doc.eq(state.doc)).toBe(true);
    expect(joined.apply(decideChanges(joined,false)!).doc.eq(accepted.doc)).toBe(true);
  });
});
