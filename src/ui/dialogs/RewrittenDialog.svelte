<script lang="ts">
  /* The member accepted a new wording, but the document did not take it. The text must not be lost. */
  import Modal from '../controls/Modal.svelte';
  import type { AppState } from '../../state/app.svelte';

  let { app, reason, text, onclose }: { app: AppState; reason: string; text: string; onclose: () => void } = $props();
  const id = $props.id();
  let field: HTMLTextAreaElement;
  let blocked = $state(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      blocked = true;
      field.focus();
      field.select();
      return;
    }
    onclose();
    app.toast('Copied.');
  }
</script>

<Modal title="The text was not replaced" {onclose} width={520} describedby="{id}-why">
  <p id="{id}-why">{reason} You can copy the new text.</p>
  <label class="fp-editor-field"><span>New text</span><textarea class="fp-editor-input" rows="6" readonly value={text} bind:this={field}></textarea></label>
  <p role="alert">{blocked ? 'The browser blocked copying. The text is selected, so you can copy it with the keyboard.' : ''}</p>
  {#snippet actions()}
    <button type="button" class="fp-btn fp-btn-text" onclick={onclose}>Close</button>
    <button type="button" class="fp-btn fp-btn-primary" onclick={copy}>Copy</button>
  {/snippet}
</Modal>

<style>
  p { margin: 0; }
  p:empty { display: none; }
  textarea { height: auto; resize: vertical; }
</style>
