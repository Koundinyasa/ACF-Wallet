/**
 * Fades out the startup screen (#boot in index.html) once the wallet screens have drawn their
 * first screen, and not before MIN_MS, so it doesn't flash by on fast phones.
 */
const MIN_MS = 700;
/** Never keep the startup screen up longer than this, even if the first screen never draws. */
const MAX_MS = 8_000;

export function hideBootWhenReady(boot = document.getElementById("boot"), app = document.getElementById("app")): void {
  if (!boot || !app) return;
  const started = performance.now();
  let done = false;

  const hide = () => {
    if (done) return;
    done = true;
    observer.disconnect();
    clearTimeout(fallback);
    const wait = Math.max(0, MIN_MS - (performance.now() - started));
    setTimeout(() => {
      boot.classList.add("done");
      boot.addEventListener("transitionend", () => boot.remove(), { once: true });
    }, wait);
  };

  const observer = new MutationObserver(() => {
    if (app.childElementCount > 0) hide();
  });
  observer.observe(app, { childList: true });
  const fallback = setTimeout(hide, MAX_MS);
  if (app.childElementCount > 0) hide();
}
