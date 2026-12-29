<script lang="ts">
  import { tick } from 'svelte';
  import Popover from './Popover.svelte';
  import { FONT_SIZES } from '../../model/styles';

  interface Props {
    /** Undefined when the selection has several sizes. */
    value: number | undefined;
    disabled?: boolean;
    onpick: (size: number) => void;
    /** Back to the text without a change. */
    onleave: () => void;
  }
  let { value, disabled = false, onpick, onleave }: Props = $props();

  let field: HTMLInputElement | undefined = $state();
  let list: HTMLDivElement | undefined = $state();
  let open = $state(false);
  let draft: string | null = $state(null);
  const shown = $derived(draft ?? (value === undefined ? '' : String(value)));

  function pick(size: number) {
    draft = null;
    open = false;
    if (Number.isFinite(size) && size > 0) onpick(size);
    else onleave();
  }

  async function enterList() {
    open = true;
    await tick();
    const chosen = list?.querySelector<HTMLElement>('[aria-selected="true"]') ?? list?.querySelector<HTMLElement>('button');
    chosen?.focus();
  }

  function fieldKey(e: KeyboardEvent) {
    if (e.key === 'Enter') pick(parseFloat(draft ?? ''));
    else if (e.key === 'ArrowDown') {
      e.preventDefault();
      void enterList();
    } else if (e.key === 'Escape') {
      // An open list takes the first Escape.
      draft = null;
      onleave();
    }
  }

  function listKey(e: KeyboardEvent) {
    const options = [...(list?.querySelectorAll('button') ?? [])];
    const at = options.indexOf(document.activeElement as HTMLButtonElement);
    const to = { ArrowDown: Math.min(at + 1, options.length - 1), ArrowUp: at - 1, Home: 0, End: options.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    (options[to] ?? field)?.focus();
  }
</script>

<input
  class="size-input"
  aria-label="Font size"
  title="Font size"
  inputmode="decimal"
  value={shown}
  {disabled}
  bind:this={field}
  onfocus={(e) => {
    draft = shown;
    if (!list?.contains(e.relatedTarget as Node | null)) open = true;
    e.currentTarget.select();
  }}
  oninput={(e) => (draft = e.currentTarget.value)}
  onkeydown={fieldKey}
  onblur={() => (draft = null)}
/>
{#if open && field}
  <Popover anchor={field} onclose={() => (open = false)} label="size" focusFirst={false}>
    <!-- One stop for Tab is the field. The arrow keys move in the list. -->
    <div class="sizes" role="listbox" aria-label="Font sizes" tabindex="-1" bind:this={list} onkeydown={listKey} onmousedown={(e) => e.preventDefault()}>
      {#each FONT_SIZES as size (size)}
        <button type="button" role="option" tabindex="-1" aria-selected={value === size} class="opt" class:on={value === size} onclick={() => pick(size)}>{size}</button>
      {/each}
    </div>
  </Popover>
{/if}

<style>
  .size-input {
    width: 38px;
    height: 26px;
    text-align: center;
    border: 1px solid var(--fp-border-strong);
    border-radius: var(--fp-radius-sm);
    background: transparent;
    padding: 0;
  }
  .size-input:focus {
    outline: 2px solid var(--fp-accent);
    border-color: transparent;
  }
  .sizes {
    display: grid;
    max-height: 60vh;
    overflow: auto;
    min-width: 64px;
    margin: -4px;
  }
  .opt {
    border: none;
    background: none;
    text-align: center;
    padding: 6px 14px;
    border-radius: var(--fp-radius-sm);
  }
  .opt:hover {
    background: var(--fp-hover);
  }
  .opt.on {
    background: var(--fp-active);
  }
</style>
