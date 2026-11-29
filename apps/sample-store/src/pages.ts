/**
 * The demo shop. It looks like an ordinary store: nothing on the page mentions flags.
 * It re-checks every 2s, so a change approved in Slack shows up without a reload.
 */
import { FLAG } from "./checkout.js";
import { flagsFor } from "./flags.js";
import { homePage } from "./home.js";

const NAMES = ["Sam", "Priya", "Leo", "Maya", "Omar", "Zoe", "Kenji", "Ana", "Noah", "Ivy", "Ravi", "Lena", "Theo", "Aisha", "Ben", "Mei"];

export function displayName(user: string): string {
  const n = Number(/(\d+)$/.exec(user)?.[1]);
  return Number.isFinite(n) && n > 0 ? NAMES[(n - 1) % NAMES.length] : user;
}

export async function viewFor(user: string) {
  const [page, flags] = await Promise.all([homePage(user), flagsFor(user)]);
  return { banner: page.banner, headline: page.headline, express: flags.isFeatureEnabled(FLAG) };
}

export function storeHtml(user: string): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Acme Store</title><style>
:root{--bg:#f6f5f2;--card:#fff;--ink:#1c1b19;--muted:#6b6862;--line:#e4e1da;--brand:#5b3df5}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.45 ui-sans-serif,system-ui,sans-serif}
.wrap{max-width:960px;margin:0 auto;padding:24px 16px 48px}
nav{display:flex;align-items:center;gap:20px;margin-bottom:20px;flex-wrap:wrap}
.brand{font-weight:800;font-size:22px;letter-spacing:-.02em;margin-right:auto}
nav a{color:var(--muted);text-decoration:none;font-size:15px}
.search{flex:1 1 200px;max-width:280px;padding:8px 12px;border-radius:10px;border:1px solid var(--line);background:var(--card);font:inherit;font-size:14px}
.acct{font-size:14px;padding:6px 12px;border-radius:99px;background:var(--card);border:1px solid var(--line)}
.banner{background:#fde68a;padding:10px 14px;border-radius:10px;margin-bottom:20px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:16px;margin:20px 0 28px}
.item{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px}
.img{height:110px;border-radius:10px;margin-bottom:12px;font-size:48px;display:grid;place-items:center;background:#efece6}
.co{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:22px}
.co.express{border:2px solid var(--brand)}
.steps{display:flex;gap:8px;margin:12px 0 16px;flex-wrap:wrap}.steps span{font-size:13px;padding:6px 10px;border-radius:8px;background:#efece6}
button{font:inherit;font-weight:700;border:0;border-radius:12px;padding:14px 20px;cursor:pointer;width:100%;color:#fff;background:#8a867e}
.co.express button{background:linear-gradient(90deg,#5b3df5,#9b3df5);font-size:18px}
.toast{margin-top:12px;min-height:1.4em;font-weight:600}
@keyframes pop{0%{box-shadow:0 0 0 0 rgba(91,61,245,.5)}100%{box-shadow:0 0 0 18px rgba(91,61,245,0)}}.pop{animation:pop .9s ease-out}
</style>
<div class="wrap">
  <nav><div class="brand">Acme Store</div><a href="#">New in</a><a href="#">Sale</a>
    <input class="search" placeholder="Search products"><span class="acct" id="acct"></span></nav>
  <div id="banner" class="banner" hidden></div>
  <h1 id="headline" style="margin:0 0 4px"></h1><div style="color:var(--muted)">Free returns on every order.</div>
  <div class="grid">
    <div class="item"><div class="img">🧢</div><b>Cap</b><div style="color:var(--muted)">$19.99</div></div>
    <div class="item"><div class="img">🧦</div><b>Socks</b><div style="color:var(--muted)">$5.50</div></div>
    <div class="item"><div class="img">👟</div><b>Sneakers</b><div style="color:var(--muted)">$42.00</div></div>
  </div>
  <div id="co" class="co"><h2 id="coTitle" style="margin:0"></h2><div class="steps" id="steps"></div>
    <button id="pay"></button><div class="toast" id="toast"></div></div>
</div>
<script>
const user=${JSON.stringify(user)};const $=id=>document.getElementById(id);let last=null;
$('acct').textContent='👤 '+${JSON.stringify(displayName(user))};
const CLASSIC={title:"Your cart · $67.49",steps:["1. Address","2. Shipping","3. Payment","4. Review"],btn:"Continue to step 1 of 4"};
const EXPRESS={title:"Pay $67.49",steps:["Saved address","Visa •••• 4242","Free shipping"],btn:"Pay in one tap"};
async function tick(){
  try{const v=await (await fetch('/api/view?user='+encodeURIComponent(user))).json();
    $('banner').hidden=!v.banner;$('banner').textContent=v.banner||'';$('headline').textContent=v.headline;
    const c=v.express?EXPRESS:CLASSIC;$('co').className='co'+(v.express?' express':'');
    $('coTitle').textContent=c.title;$('pay').textContent=c.btn;
    $('steps').replaceChildren(...c.steps.map(s=>{const e=document.createElement('span');e.textContent=s;return e}));
    if(last!==null&&last!==v.express){$('co').classList.add('pop');setTimeout(()=>$('co').classList.remove('pop'),900)}
    last=v.express;
  }catch{}
}
$('pay').onclick=async()=>{const r=await fetch('/checkout?user='+encodeURIComponent(user));
  $('toast').textContent=r.ok?'Order placed ✓ Thanks for shopping!':'Payment failed. Please try again.'};
tick();setInterval(tick,2000);
</script>`;
}
