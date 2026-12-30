import { PULL_LIMIT } from './request';
import type { CollabAuthority, CollaborationUpdates } from '../types';
import { SCHEMA_VERSION, type DocContentJSON } from '../../model/document';

type Request = <T>(path:string, options?:RequestInit) => Promise<T>;

/** The service refuses steps from an editor with another document schema under this code. */
const OUTDATED = 'EDITOR_OUTDATED';

export const isOutdated = (error:unknown) => !!error && typeof error==='object' && 'code' in error && error.code===OUTDATED;

export class NativeCollaboration implements CollabAuthority {
  private attempt: {body:string; key:string} | undefined;

  constructor(private request:Request) {}

  async snapshot(id:string) {
    const document = await this.request<{content:DocContentJSON; collaborationVersion:number}>('/documents?id=' + id);
    return {doc:document.content,version:document.collaborationVersion};
  }

  async stepsSince(id:string, version:number) {
    const updates = await this.request<CollaborationUpdates & {schemaVersion?:number}>('/collaboration/' + id + '?version=' + version,
      {signal:AbortSignal.timeout(PULL_LIMIT)});
    // Stop before applying steps this editor would read incompletely.
    if ((updates.schemaVersion ?? SCHEMA_VERSION) !== SCHEMA_VERSION) throw Object.assign(new Error('Editor outdated'),{code:OUTDATED});
    return updates;
  }

  async push(id:string, version:number, steps:unknown[], clientID:string | number, keep=false) {
    const body = JSON.stringify({version,schemaVersion:SCHEMA_VERSION,steps,clientId:clientID,...(keep ? {keep} : {})});
    if (this.attempt?.body !== body) this.attempt={body,key:crypto.randomUUID()};
    const response = await this.request<{accepted:boolean}>('/collaboration/' + id, {
      method:'POST', headers:{'Content-Type':'application/json','Idempotency-Key':this.attempt.key}, body,
    });
    this.attempt = undefined;
    return response.accepted;
  }

  async publishSelection(id:string, clientId:string, version:number, anchor:number, head:number) {
    await this.request('/collaboration/' + id,{
      method:'PUT', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({clientId,version,anchor,head}),
    });
  }

  subscribe(_id:string, onSteps:()=>void) {
    const timer = setInterval(onSteps,800);
    window.addEventListener('online',onSteps);
    return () => {
      clearInterval(timer);
      window.removeEventListener('online',onSteps);
    };
  }
}
