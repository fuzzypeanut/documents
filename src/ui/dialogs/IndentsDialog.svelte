<script lang="ts">
  /* The indents of the selected paragraphs as numbers: the same as the ruler markers, without dragging a small handle. */
  import { tick } from 'svelte';
  import Modal from '../controls/Modal.svelte';
  import { measurementUnits, pageDimensionsPt, type PageSetup } from '../../model/page';
  import { forEachParagraph, sectionAt, setParagraphAttrs } from '../../engine/commands';
  import { PT_PER_CM, PT_PER_IN, round } from '../../model/units';
  import type { ParagraphAttrs } from '../../model/schema';
  import type { AppState } from '../../state/app.svelte';

  let { app, onclose }: { app: AppState; onclose: () => void } = $props();
  // svelte-ignore state_referenced_locally
  const { doc, selection } = app.ed!;
  // svelte-ignore state_referenced_locally
  const { page } = sectionAt(app.ed!);
  const widthOf = (p: PageSetup) => pageDimensionsPt(p).width - p.margins.left - p.margins.right;
  // Every selected paragraph with the width of the text in its own section.
  const paragraphs: { attrs: ParagraphAttrs; room: number }[] = [];
  // svelte-ignore state_referenced_locally
  forEachParagraph(app.ed!, (node, pos) => {
    let own = page;
    doc.forEach((block, at) => { if (at <= pos && block.type.name === 'page_break' && block.attrs.section) own = block.attrs.section; });
    paragraphs.push({ attrs: node.attrs as ParagraphAttrs, room: widthOf(own) });
  });
  if (!paragraphs.length) paragraphs.push({ attrs: selection.$from.parent.attrs as ParagraphAttrs, room: widthOf(page) });
  const units = measurementUnits(page);
  const factor = units === 'in' ? PT_PER_IN : PT_PER_CM;

  const FIELDS = [['indent', 'Left indent'], ['rightIndent', 'Right indent'], ['firstIndent', 'First line']] as const;
  type Field = (typeof FIELDS)[number][0];
  // Empty where the selected paragraphs differ.
  const shown = Object.fromEntries(FIELDS.map(([k]) => {
    const own = paragraphs.map(({ attrs }) => attrs[k] || 0);
    return [k, own.every((n) => n === own[0]) ? String(round(own[0] / factor, 2)) : ''];
  })) as Record<Field, string>;
  const errorId = $props.id();
  let edits = $state({ ...shown });

  // Only a changed field is set, so the others keep their exact length in every paragraph.
  const patch = $derived(Object.fromEntries(FIELDS.filter(([k]) => edits[k] !== shown[k]).map(([k]) => [k, round(Number(edits[k].trim().replace(',', '.') || NaN) * factor, 2)])) as Partial<Record<Field, number>>);
  const problem = $derived.by((): { fields: Field[]; text: string } | null => {
    const wrong = FIELDS.map(([k]) => k).filter((k) => k in patch && !Number.isFinite(patch[k]));
    if (wrong.length) return { fields: wrong, text: 'Enter a number.' };
    const changed = Object.keys(patch) as Field[];
    if (!changed.length) return null;
    const all = paragraphs.length > 1;
    // A paragraph that was already outside the limits, from an imported file, may stay so but not get worse.
    for (const { attrs, room } of paragraphs) {
      const [left, right, first] = FIELDS.map(([k]) => attrs[k] || 0);
      const [newLeft, newRight, newFirst] = FIELDS.map(([k]) => patch[k] ?? (attrs[k] || 0));
      if (patch.rightIndent !== undefined && newRight < 0) return { fields: ['rightIndent'], text: `The text must stay between the page margins${all ? ' in every selected paragraph' : ''}.` };
      if (newLeft < Math.min(0, left) || newLeft + newFirst < Math.min(0, left + first)) return { fields: changed.filter((k) => k !== 'rightIndent'), text: `The text must stay between the page margins${all ? ' in every selected paragraph' : ''}.` };
      if (newRight + newLeft + Math.max(0, newFirst) > Math.max(room - 18, right + left + Math.max(0, first))) return { fields: changed, text: `The indents leave no room for text${all ? ' in every selected paragraph' : ''}.` };
    }
    return null;
  });

  function apply() {
    if (problem) return;
    const set = { ...patch };
    close();
    if (Object.keys(set).length) app.run(setParagraphAttrs(set));
  }
  /* The menu that opened the dialog is gone, so the focus goes back to the text. */
  function close() {
    onclose();
    void tick().then(() => app.editor?.focus());
  }
</script>

<Modal title="Indents" onclose={close} onsubmit={apply} width={360}>
  {#each FIELDS as [k, label] (k)}
    <label class="row"><span>{label} ({units === 'in' ? 'inches' : 'centimetres'})</span><input class="fp-editor-input" inputmode="decimal" placeholder={shown[k] === '' ? 'Mixed' : undefined}
      aria-invalid={!!problem?.fields.includes(k)} aria-describedby={problem?.fields.includes(k) ? errorId : undefined} bind:value={edits[k]} /></label>
  {/each}
  <p>The first line is measured from the left indent. A negative number makes a hanging indent.</p>
  {#if problem}<p class="err" role="alert" id={errorId}>{problem.text}</p>{/if}
  {#snippet actions()}
    <button type="button" class="fp-btn fp-btn-text" onclick={close}>Cancel</button>
    <button type="button" class="fp-btn fp-btn-primary" disabled={!!problem} onclick={apply}>OK</button>
  {/snippet}
</Modal>

<style>
  .row {
    display: grid;
    grid-template-columns: 1fr 96px;
    align-items: center;
    gap: 16px;
    margin-bottom: 8px;
  }
  p {
    font-size: var(--fp-text-sm);
    color: var(--fp-text-muted);
  }
  .err {
    color: var(--fp-danger);
  }
</style>
