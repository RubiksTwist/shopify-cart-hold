(() => {
  const API = "https://fusetron-hold-test.alexchg0106.workers.dev";
  const root = document.currentScript?.closest(".fusetron-hold") || document.querySelector(".fusetron-hold");
  if (!root) return;
  const key = `fusetron-hold:${root.dataset.variantId}`;
  const button = root.querySelector(".fusetron-hold__button");
  const message = root.querySelector(".fusetron-hold__message");
  const active = root.querySelector(".fusetron-hold__active");
  const timer = root.querySelector(".fusetron-hold__timer");
  let clock;
  const show = (hold) => {
    active.hidden = false;
    root.querySelector(".fusetron-hold__checkout").href = hold.invoiceUrl;
    const tick = () => {
      const seconds = Math.max(0, Math.ceil((Date.parse(hold.expiresAt) - Date.now()) / 1000));
      timer.textContent = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
      if (!seconds) clearInterval(clock);
    };
    tick(); clearInterval(clock); clock = setInterval(tick, 1000);
  };
  const call = async (path, options = {}) => {
    const saved = JSON.parse(sessionStorage.getItem(key) || "null");
    const response = await fetch(`${API}${path}`, { ...options, headers: { "content-type": "application/json", ...(options.headers || {}), ...(saved?.token ? { "x-hold-session": saved.token } : {}) } });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || "The hold service is unavailable.");
    return body;
  };
  button.addEventListener("click", async () => {
    button.disabled = true; message.textContent = "Creating your reservation…";
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) || "null");
      const result = await call("/holds", { method: "POST", headers: { "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ variantId: root.dataset.variantId, sessionToken: saved?.token }) });
      sessionStorage.setItem(key, JSON.stringify({ id: result.hold.id, token: result.sessionToken }));
      show(result.hold); message.textContent = "This item is reserved for you.";
    } catch (error) { message.textContent = error.message; } finally { button.disabled = false; }
  });
  root.querySelector(".fusetron-hold__release").addEventListener("click", async () => {
    const saved = JSON.parse(sessionStorage.getItem(key) || "null");
    if (!saved) return;
    try { await call(`/holds/${saved.id}/release`, { method: "POST" }); message.textContent = "Release requested."; active.hidden = true; } catch (error) { message.textContent = error.message; }
  });
})();
