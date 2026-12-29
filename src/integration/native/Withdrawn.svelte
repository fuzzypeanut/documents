<script lang="ts">
  import type { AppState } from '../../state/app.svelte';

  let { app }: { app: AppState } = $props();
  let checking = $state(false);
  async function check() {
    if (checking) return;
    checking = true;
    try {
      await app.reopen(app.docId);
    } finally {
      checking = false;
    }
  }
  /** The editor had the focus and is gone. */
  const focus = (heading: HTMLElement) => heading.focus();
</script>

<section class="wd" role="alert">
  <h1 tabindex="-1" use:focus>You no longer have access to this document</h1>
  <p>It is no longer shared with you, or it was deleted. Its content was removed from this page.</p>
  {#if app.withdrawn === 'kept'}
    <p>Your unsent changes are kept on this device, encrypted in this browser. If you get access again, open the document here and they are offered to you.</p>
  {:else if app.withdrawn === 'lost'}
    <p>Your last unsent changes could not be kept on this device.</p>
  {/if}
  <div class="actions">
    <button type="button" class="fp-btn" aria-disabled={checking} onclick={check}>{checking ? 'Checking…' : 'Check again'}</button>
    <button type="button" class="fp-btn fp-btn-primary" onclick={() => app.returnToLibrary()}>Return to Documents</button>
  </div>
</section>

<style>
  .wd {
    flex: 1;
    overflow: auto;
    padding: 48px 24px;
    max-width: 560px;
    margin: 0 auto;
    color: var(--fp-text);
  }
  h1 {
    font-size: 20px;
    outline: none;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 24px;
  }
</style>
