<script lang="ts">
  import { onMount, tick, type Snippet } from 'svelte';

  interface Props {
    anchor: HTMLElement;
    onclose: () => void;
    children: Snippet;
    label?: string;
    align?: 'start' | 'end';
    focusFirst?: boolean;
  }
  let { anchor, onclose, children, label, align = 'start', focusFirst = true }: Props = $props();
  let el: HTMLDivElement | undefined = $state();
  let left = $state(0);
  let top = $state(0);

  onMount(() => {
    const r = anchor.getBoundingClientRect();
    left = align === 'end' ? r.right : r.left;
    top = r.bottom + 4;
    void tick().then(() => {
      if (!el) return;
      const p = el.getBoundingClientRect();
      if (align === 'end') left = r.right - p.width;
      if (left + p.width > innerWidth - 8) left = Math.max(8, innerWidth - p.width - 8);
      if (top + p.height > innerHeight - 8) top = Math.max(8, r.top - p.height - 4);
      if (focusFirst) (el.querySelector('input, button, [tabindex]') as HTMLElement | null)?.focus({ preventScroll: true });
    });
    const holds = (node: Node | null) => !!el?.contains(node) || anchor.contains(node);
    const down = (e: PointerEvent) => {
      if (!holds(e.target as Node)) onclose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // After a click on an empty part of the popover nothing has the focus.
      const focused = document.activeElement;
      // Elsewhere Escape belongs to what has the focus, such as the text.
      if (!focused || focused === document.body || holds(focused)) {
        e.stopPropagation();
        anchor.focus();
      }
      // Last, because an anchor may open its popover when it gets the focus.
      onclose();
    };
    // The event of the element that loses the focus does not always name the next one.
    const leave = (e: FocusEvent) => {
      if (!holds(e.target as Node)) onclose();
    };
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('focusin', leave, true);
    return () => {
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('focusin', leave, true);
    };
  });
</script>

<div class="fp-popover" role="dialog" aria-label={label} bind:this={el} style:left="{left}px" style:top="{top}px">
  {@render children()}
</div>
