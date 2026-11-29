/**
 * Demo traffic for the sample store.
 *   pnpm sim                      run traffic (default 200 users, 5 req/s)
 *   pnpm sim --users 500 --rps 10
 *   pnpm sim inject 0.3           make 30% of NEW checkout requests fail
 *   pnpm sim heal                 stop failures
 */
const STORE = process.env.STORE_URL ?? `http://${process.env.STORE_HOST ?? "127.0.0.1"}:${process.env.STORE_PORT ?? 4200}`;
const args = process.argv.slice(2);
const opt = (name: string, d: number) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : d;
};

async function setErrors(rate: number) {
  const res = await fetch(`${STORE}/admin/errors`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rate }) });
  console.log(`new_checkout error rate is now ${((await res.json()) as { newCheckoutErrorRate: number }).newCheckoutErrorRate * 100}%`);
}

async function traffic() {
  const users = opt("users", 200);
  const rps = opt("rps", 5);
  let ok = 0;
  let failed = 0;
  let newFlow = 0;
  console.log(`Sending ~${rps} req/s from ${users} users to ${STORE}. Ctrl+C to stop.`);
  setInterval(() => {
    for (let i = 0; i < rps; i++) {
      const user = `user-${Math.floor(Math.random() * users) + 1}`;
      const path = Math.random() < 0.8 ? "/checkout" : "/";
      fetch(`${STORE}${path}?user=${user}`)
        .then(async (r) => {
          if (r.ok) ok++;
          else failed++;
          if (path === "/checkout" && r.ok && ((await r.json()) as { flow?: string }).flow === "new") newFlow++;
        })
        .catch(() => failed++);
    }
  }, 1000);
  setInterval(() => {
    console.log(`ok ${ok} · failed ${failed} · new checkout ${newFlow}`);
    ok = failed = newFlow = 0;
  }, 10_000);
}

const cmd = args[0];
if (cmd === "inject") await setErrors(Number(args[1] ?? 0.3));
else if (cmd === "heal") await setErrors(0);
else await traffic();
