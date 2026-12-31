import { collab, getVersion, receiveTransaction, sendableSteps } from 'prosemirror-collab';
import { type EditorState, Plugin, PluginKey, type Transaction } from 'prosemirror-state';
import { Mapping, Step } from 'prosemirror-transform';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import { schema } from '../model/schema';
import { removesPictures } from '../model/stored';
import { isPutBack, markOthers } from './others';
import type { CollabAuthority, CollaborationUpdates, PresenceState } from '../integration/types';

/** An edit that is sent this often without a confirmed or a new version ends the connection, after about 36 seconds. */
const MAX_STALLS = 8;

const presenceKey = new PluginKey<DecorationSet>('document-presence');

const remotePresence = new Plugin({
  key: presenceKey,
  state: {
    init: () => DecorationSet.empty,
    apply(tr, state) {
      return (tr.getMeta(presenceKey) as DecorationSet | undefined) ?? state.map(tr.mapping,tr.doc);
    },
  },
  props: { decorations: state => presenceKey.getState(state) },
});

function drawPresence(view:EditorView, peers:PresenceState[], clientID:string | number) {
  const state = view.state;
  const mapping = new Mapping();
  for (const step of sendableSteps(state)?.steps ?? []) mapping.appendMap(step.getMap());
  const decorations: Decoration[] = [];
  for (const peer of peers) {
    if (peer.clientId === clientID) continue;
    const anchor = mapping.map(peer.anchor);
    const head = mapping.map(peer.head);
    if (anchor < 0 || head < 0 || anchor > state.doc.content.size || head > state.doc.content.size) continue;
    const tone = Number.parseInt(peer.user.id.slice(0,4),16) % 4;
    const color = Number.isFinite(tone) ? ' fp-peer-' + tone : '';
    if (anchor !== head) {
      decorations.push(Decoration.inline(Math.min(anchor,head),Math.max(anchor,head),{class:'fp-peer-selection'+color}));
    }
    decorations.push(Decoration.widget(head, () => {
      const marker = view.dom.ownerDocument.createElement('span');
      marker.className = 'fp-peer-cursor'+color;
      marker.setAttribute('aria-hidden','true');
      marker.title = peer.user.name;
      return marker;
    }, {key:'participant-'+peer.clientId}));
  }
  view.dispatch(state.tr.setMeta(presenceKey,DecorationSet.create(state.doc,decorations)).setMeta('addToHistory',false));
}

/** The steps of the service. Those of others are known to Undo, which must not remove what they wrote. */
export function received(state:EditorState, steps:Step[], clientIDs:(string | number)[], clientID:string | number) {
  const tr=receiveTransaction(state,steps,clientIDs,{mapSelectionBackward:true});
  let own=0;
  while (clientIDs[own]===clientID) own++;
  const first=(tr.getMeta('rebased') as number | undefined) ?? 0;
  const theirs=Array.from({length:Math.max(0,steps.length-own)},(_,i) => first+i);
  // Own unsent steps come last, once more. Among them can be text of others that Undo has put back.
  const unsent=(tr.getMeta('collab$') as {unconfirmed:{origin:Transaction}[]}).unconfirmed;
  if (theirs.length) unsent.forEach(({origin},i) => { if (isPutBack(origin)) theirs.push(tr.steps.length-unsent.length+i); });
  return markOthers(tr,theirs);
}

export function createCollabConnector(
  authority: CollabAuthority, docId: string, version: number, clientID: string | number,
  observer?: {
    updated(pulled:CollaborationUpdates, pending:boolean):void;
    failed(error:unknown, pending:boolean):void;
  },
) {
  const plugin = collab({version,clientID});
  let view: EditorView | null = null;
  let running: Promise<boolean> | undefined;
  let unsubscribe: (()=>void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let publishAt = 0;
  let previousSelection = '';
  let stopped = false;
  let retryAt = 0;
  let misses = 0;
  let stalls = 0;
  let stalledAt: number | undefined;
  let sentFrom: number | undefined;
  let keptFor: unknown;

  const pending = () => !!view && !!sendableSteps(view.state);

  async function run(active:EditorView) {
    try {
      for (let iteration=0; iteration<16; iteration++) {
        if (view !== active || stopped) return false;
        const pulled = await authority.stepsSince(docId,getVersion(active.state));
        if (view !== active || stopped) return false;
        if (pulled.steps.length) {
          active.dispatch(received(active.state, pulled.steps.map(step => Step.fromJSON(schema,step)), pulled.clientIDs, clientID));
        }
        const sendable = sendableSteps(active.state);
        observer?.updated(pulled,!!sendable);
        if (view !== active || stopped) return false;
        const held = getVersion(active.state);
        if (held !== stalledAt) stalls=0;
        // After an edit was sent, the service has a newer version: this edit, or the one that came before it.
        if (sentFrom === held || (pulled.version !== undefined && !Number.isSafeInteger(pulled.version))) {
          stalls = sendable ? stalls+1 : 1;
          stalledAt=held;
          sentFrom=undefined;
          if (stalls === MAX_STALLS) {
            stopped=true;
            observer?.failed(Object.assign(new Error('The service does not confirm this edit.'),{status:409}),true);
            return false;
          }
          retryAt=Date.now()+Math.min(8000,400*2**stalls);
          return false;
        }
        if (pulled.version !== undefined && held < pulled.version) continue;
        if (pulled.presence) drawPresence(active,pulled.presence,clientID);
        if (sendable) {
          if (pulled.role && !['owner','editor'].includes(pulled.role)) return false;
          const batch:unknown[]=[];
          let bytes=0;
          for (const step of sendable.steps.slice(0,32)) {
            const value=step.toJSON();
            bytes+=new TextEncoder().encode(JSON.stringify(value)).byteLength+1;
            if (batch.length && bytes>3_900_000) break;
            batch.push(value);
          }
          // When an edit continues in the next request, the service cannot see how much it removes, so the page asks for a copy.
          const edit=sendable.origins[batch.length-1];
          const keep=sendable.origins[batch.length]===edit && edit!==keptFor && removesPictures(edit);
          if (await authority.push(docId,sendable.version,batch,sendable.clientID,keep) && keep) keptFor=edit;
          sentFrom=held;
          continue;
        }
        if (authority.publishSelection && typeof clientID==='string' && ['owner','editor'].includes(pulled.role ?? '')) {
          const {anchor,head} = active.state.selection;
          const version = getVersion(active.state);
          const selection = [version,anchor,head].join('/');
          if (active.hasFocus() && (selection !== previousSelection || Date.now()>=publishAt)) {
            await authority.publishSelection(docId,clientID,version,anchor,head);
            previousSelection=selection;
            publishAt=Date.now()+2500;
          }
        }
        misses=0;
        retryAt=0;
        return true;
      }
    } catch (error) {
      if (view === active && !stopped) {
        misses++;
        retryAt=Date.now()+Math.min(8000,400*2**misses);
        observer?.failed(error,pending());
      }
    }
    return false;
  }

  function sync(force=false):Promise<boolean> {
    if (!view || stopped) return Promise.resolve(false);
    if (running) return running;
    if (!force && Date.now()<retryAt) return Promise.resolve(false);
    running=run(view).finally(() => {running=undefined;});
    return running;
  }

  return {
    plugin,
    presencePlugin:remotePresence,
    start(active:EditorView) {
      view=active;
      unsubscribe=authority.subscribe(docId,()=>void sync());
      void sync();
    },
    changed() {
      if (!view || stopped || timer) return;
      timer=setTimeout(() => {timer=undefined; void sync();},180);
    },
    sync,
    pending,
    stop() {
      stopped=true;
      unsubscribe?.();
      clearTimeout(timer);
      view=null;
    },
  };
}
