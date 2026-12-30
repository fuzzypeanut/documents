<script lang="ts">
  /* Before content of another application (PRD 0101) goes into the document: who will see it, how it is described, and its size. */
  import Modal from '../controls/Modal.svelte';
  import { asOf } from '../../../../sdk-typescript/src/content-sources';
  import { MAX_CONTENT_WIDTH, MIN_CONTENT_WIDTH } from '../../model/content';
  import type { ContentRequest } from '../../state/app.svelte';

  let { request, onclose }: { request: ContentRequest; onclose: () => void } = $props();
  // svelte-ignore state_referenced_locally
  const { mode, source, content, submit, cancel } = request;
  const title = { insert: 'Insert from ' + source, refresh: 'Refresh content', fix: 'Store a fixed copy', edit: 'Description and size' }[mode];
  const id = $props.id();
  let kind = $state('fixed');
  // svelte-ignore state_referenced_locally
  let alt = $state(request.alt);
  // The provider's description can name what only some readers may see, so live content starts without one.
  let liveAlt = $state('');
  // svelte-ignore state_referenced_locally
  let width = $state<number | null | undefined>(request.width);
  let wrong = $state<'' | 'alt' | 'width'>('');
  let altField: HTMLInputElement | undefined = $state();
  let widthField: HTMLInputElement | undefined = $state();
  const live = $derived(kind === 'live');
  let done = false;

  function close() {
    if (!done) cancel();
    done = true;
    onclose();
  }
  function apply() {
    const text = (live ? liveAlt : alt).trim();
    const size = width ?? null;
    wrong = !text ? 'alt' : size !== null && !(size >= MIN_CONTENT_WIDTH && size <= MAX_CONTENT_WIDTH) || widthField?.validity.badInput ? 'width' : '';
    if (wrong) return (wrong === 'alt' ? altField : widthField)?.focus();
    done = true;
    onclose();
    submit({ live, alt: text, width: size });
  }
</script>

<Modal {title} onclose={close} onsubmit={apply} width={520} describedby={content ? id + '-who' : undefined}>
  {#if mode === 'insert' && request.live}
    <fieldset>
      <legend>What the document gets</legend>
      <label><input type="radio" bind:group={kind} value="fixed" /> Fixed copy</label>
      <label><input type="radio" bind:group={kind} value="live" /> Live content</label>
    </fieldset>
  {/if}
  {#if content}
    <!-- Who will see it is read out when the dialog opens and when the choice changes. -->
    <div id="{id}-who" class="who" aria-live="polite">
      {#if live}
        <p>The document stores no values. Each reader sees the newest content, and only with access to the source.</p>
      {:else}
        <p><strong>Everybody who can read this document sees this content and its name, also without access to the source.</strong></p>
        <p>{content.name}, {asOf(content)}</p>
        {#if content.outdated}<p>The source has changed since. These values are old and may hold content that was removed from it.</p>{/if}
      {/if}
    </div>
  {/if}
  <div class="fp-editor-field">
    <label for="{id}-alt">Description for people who do not see the content</label>
    {#if live}
      <input id="{id}-alt" class="fp-editor-input" maxlength="1000" aria-required="true" bind:value={liveAlt} bind:this={altField} aria-invalid={wrong === 'alt'} aria-describedby="{id}-help {id}-wrong" />
      <small id="{id}-help">Everybody who can read this document sees the description, also without access to the source.</small>
    {:else}
      <input id="{id}-alt" class="fp-editor-input" maxlength="1000" aria-required="true" bind:value={alt} bind:this={altField} aria-invalid={wrong === 'alt'} aria-describedby="{id}-wrong" />
    {/if}
  </div>
  <div class="fp-editor-field">
    <label for="{id}-width">Width in pixels, empty for the natural width</label>
    <input id="{id}-width" class="fp-editor-input" type="number" min={MIN_CONTENT_WIDTH} max={MAX_CONTENT_WIDTH} bind:value={width} bind:this={widthField} aria-invalid={wrong === 'width'} aria-describedby="{id}-wrong" />
  </div>
  <p id="{id}-wrong" class="err" role="alert">{wrong === 'alt' ? 'Enter a description.' : wrong === 'width' ? `Enter a width from ${MIN_CONTENT_WIDTH} to ${MAX_CONTENT_WIDTH}, or none.` : ''}</p>
  {#snippet actions()}
    <button type="button" class="fp-btn fp-btn-text" onclick={close}>Cancel</button>
    <button type="button" class="fp-btn fp-btn-primary" aria-describedby={content ? id + '-who' : undefined} onclick={apply}>{{ insert: 'Insert', refresh: 'Refresh', fix: 'Store copy', edit: 'Apply' }[mode]}</button>
  {/snippet}
</Modal>

<style>
  fieldset { border: 0; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 4px 20px; }
  legend { padding: 0; margin-bottom: 4px; }
  .who { display: grid; gap: 8px; }
  p { margin: 0; overflow-wrap: anywhere; }
  .err { color: var(--fp-danger); }
  .err:empty { display: none; }
</style>
