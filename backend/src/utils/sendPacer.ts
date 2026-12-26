// Spaces campaign emails out so the mail server never sees a burst. InMotion's firewall
// blocked this app's address in December 2026; hourly volume was well under their limit,
// but each batch went out four at a time with a fresh login per email.
//
// One pacer is shared by every campaign and every sender mailbox, because the hosting
// limit applies to the whole domain rather than to one mailbox.
export function createPacer(
  intervalMs: number,
  now: () => number = Date.now,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): () => Promise<void> {
  let nextSlot = 0;
  return async function waitForTurn() {
    const slot = Math.max(now(), nextSlot);
    nextSlot = slot + intervalMs;
    const wait = slot - now();
    if (wait > 0) await sleep(wait);
  };
}
