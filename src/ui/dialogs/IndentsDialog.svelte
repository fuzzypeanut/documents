<script lang="ts">
  /* The indents of the selected paragraphs as numbers: the same as the ruler markers, without dragging a small handle. */
  import Modal from '../controls/Modal.svelte';
  import { measurementUnits, pageDimensionsPt } from '../../model/page';
  import { sectionAt, setParagraphAttrs } from '../../engine/commands';
  import { PT_PER_CM, PT_PER_IN, round } from '../../model/units';
  import type { AppState } from '../../state/app.svelte';

  let { app, onclose }: { app: AppState; onclose: () => void } = $props();
  // svelte-ignore state_referenced_locally
  const { page } = sectionAt(app.ed!);
  // svelte-ignore state_referenced_locally
  const para = app.ed!.selection.$from.parent.attrs;
  const units = measurementUnits(page);
  const factor = units === 'in' ? PT_PER_IN : PT_PER_CM;
  const room = pageDimensionsPt(page).width - page.margins.left - page.margins.right;

  const FIELDS = [['indent', 'Left indent'], ['rightIndent', 'Right indent'], ['firstIndent', 'First line']] as const;
  type Field = (typeof FIELDS)[number][0];
  const old = Object.fromEntries(FIELDS.map(([k]) => [k, para[k] || 0])) as Record<Field, number>;
  const shown = Object.fromEntries(FIELDS.map(([k]) => [k, String(round(old[k] / factor, 2))])) as Record<Field, string>;
  let edits = $state({ ...shown });

  // An unchanged field keeps its exact length, and in the other selected paragraphs their own.
  const next = $derived(Object.fromEntries(FIELDS.map(([k]) => [k, edits[k] === shown[k] ? old[k] : round(Number(edits[k].trim().replace(',', '.') || NaN) * factor, 2)])) as Record<Field, number>);
  const error = $derived(
    Object.values(next).some((n) => !Number.isFinite(n)) ? 'Enter a number in every field.'
    : next.indent < 0 || next.rightIndent < 0 || next.indent + next.firstIndent < 0 ? 'The text must stay between the page margins.'
    : next.rightIndent + next.indent + Math.max(0, next.firstIndent) > room - 18 ? 'The indents leave no room for text.'
    : null,
  );

  function apply() {
    if (error) return;
    const patch = Object.fromEntries(FIELDS.filter(([k]) => edits[k] !== shown[k]).map(([k]) => [k, next[k]]));
    onclose();
    app.run(setParagraphAttrs(patch));
  }
</script>

<Modal title="Indents" {onclose} onsubmit={apply} width={360}>
  {#each FIELDS as [k, label] (k)}
    <label class="row"><span>{label} ({units === 'in' ? 'inches' : 'centimetres'})</span><input class="fp-editor-input" inputmode="decimal" bind:value={edits[k]} /></label>
  {/each}
  <p>The first line is measured from the left indent. A negative number makes a hanging indent.</p>
  {#if error}<p class="err" role="alert">{error}</p>{/if}
  {#snippet actions()}
    <button type="button" class="fp-btn fp-btn-text" onclick={onclose}>Cancel</button>
    <button type="button" class="fp-btn fp-btn-primary" disabled={!!error} onclick={apply}>OK</button>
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
