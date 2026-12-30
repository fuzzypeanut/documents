/** Shows content of another application (PRD 0101). Nothing of the provider runs here: the editor draws a table or a picture. */
import { DOMSerializer, type Node as PMNode } from 'prosemirror-model';
import type { NodeView } from 'prosemirror-view';
import type { ContentPicture, ContentTable } from '../../../sdk-typescript/src/content';
import { contentName, pictureSource, pictureWidth, tableSpec, type InsertedContent } from '../model/content';
import { MAX_CONTENT_SIDE, bitmap } from '../model/raster';
import { asOf, isContent, readingText, type ContentSources } from './contentSources';

export class ContentView implements NodeView {
  readonly dom = document.createElement('div');
  private body: HTMLElement | undefined;
  private readonly note = document.createElement('p');
  private drawn: ContentTable | ContentPicture | undefined;
  private readonly unsubscribe: () => void;

  constructor(private node: PMNode, private readonly sources: ContentSources, private readonly resized: () => void) {
    this.dom.className = 'fp-content';
    this.dom.contentEditable = 'false';
    this.dom.setAttribute('role', 'group');
    this.note.className = 'fp-content-note';
    this.dom.append(this.note);
    this.unsubscribe = sources.subscribe(() => { this.render(); this.resized(); });
    this.render();
  }

  private render() {
    const element = this.node.attrs as InsertedContent;
    const reading = element.live ? this.sources.reading(element) : undefined;
    const about = !element.live ? element as InsertedContent & { name: string; takenAt: string } : reading && isContent(reading) ? reading : undefined;
    const table = !element.live ? element.table : reading && isContent(reading) && reading.kind === 'table' ? reading.table : null;
    const picture = !element.live ? element.picture : reading && isContent(reading) && reading.kind === 'picture' ? reading.picture : null;
    const shown = table ?? picture ?? undefined;
    if (!shown || shown !== this.drawn) {
      this.body?.remove();
      this.drawn = shown;
      this.body = table ? DOMSerializer.renderSpec(document, tableSpec(table)).dom as HTMLElement
        : picture ? this.canvas(picture) : undefined;
      if (this.body) this.dom.prepend(this.body);
    }
    if (this.body) this.body.style.width = picture ? pictureWidth(picture, element.width) + 'px' : element.width ? element.width + 'px' : '';
    // The alternative text belongs to the document, not to the source.
    if (picture) this.body!.setAttribute('aria-label', element.alt);
    const missing = !element.live && this.sources.available(element.provider) === false ? '. The source is not available.' : '';
    this.note.textContent = about ? `${element.live ? 'Live from ' : ''}${element.source}: ${about.name}, ${asOf(about)}${missing}`
      : readingText(element.source, reading as Exclude<typeof reading, object | undefined>);
    this.dom.setAttribute('aria-label', contentName(element, { table, picture, name: about?.name ?? null }));
    if (table) this.body!.setAttribute('aria-label', element.alt);
    this.dom.toggleAttribute('aria-busy', reading === 'LOADING');
  }

  private canvas(picture: ContentPicture): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.className = 'fp-img';
    canvas.setAttribute('role', 'img');
    // The size is known before the picture is decoded, so the pages do not move afterwards.
    canvas.width = picture.width;
    canvas.height = picture.height;
    void bitmap(pictureSource(picture), MAX_CONTENT_SIDE).then((image) => {
      if (!image) return;
      if (this.body === canvas && image.width === picture.width && image.height === picture.height) {
        canvas.getContext('2d')?.drawImage(image, 0, 0);
        canvas.dataset.ready = 'true';
      }
      image.close();
    });
    return canvas;
  }

  update(node: PMNode) {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.render();
    return true;
  }
  selectNode() { this.dom.classList.add('ProseMirror-selectednode'); }
  deselectNode() { this.dom.classList.remove('ProseMirror-selectednode'); }
  ignoreMutation() { return true; }
  destroy() { this.unsubscribe(); }
}
