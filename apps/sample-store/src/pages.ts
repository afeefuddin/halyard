/**
 * The demo shop. It looks like an ordinary store: nothing on the page mentions flags.
 * It re-checks every 2s, so a change approved in Slack shows up without a reload.
 */
import { FLAG } from "./checkout.js";
import { flagsFor } from "./flags.js";
import { homePage } from "./home.js";
import { displayName, traitsFor } from "./shoppers.js";

export { displayName };

const COUNTRY: Record<string, string> = { IN: "India", US: "United States", GB: "United Kingdom", DE: "Germany" };
const esc = (x: string) => x.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** Who is shopping: name plus the traits segments match on, so viewers can see why two pages differ. */
function accountHtml(user: string): string {
  const t = traitsFor(user);
  const name = `<b>${esc(displayName(user))}</b>`;
  if (!t) return name;
  const flag = String.fromCodePoint(...[...t.country].map((c) => 0x1f1a5 + c.charCodeAt(0)));
  return `${name}<span>${flag} ${esc(COUNTRY[t.country] ?? t.country)}</span><span class="${t.plan === "pro" ? "plan pro" : "plan"}">${t.plan === "pro" ? "Pro member" : "Free member"}</span><span>${t.device === "mobile" ? "📱 Mobile" : "💻 Desktop"}</span>`;
}

export async function viewFor(user: string) {
  const [page, flags] = await Promise.all([homePage(user), flagsFor(user)]);
  return { banner: page.banner, headline: page.headline, express: flags.isFeatureEnabled(FLAG) };
}

export function storeHtml(user: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>acme. · ${esc(displayName(user))}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400..800&display=swap" rel="stylesheet">
<style>
:root{
  --chalk:#eef1ec;--paper:#fbfcfa;--forest:#1f4d3a;--ink:#132a20;--muted:#5d6b63;--line:#d3dad2;
  --sun:#ffc93c;--cobalt:#2d4bff;--cobalt-ink:#1a2fd1;--ok:#1d7a4b;--err:#c2321f;
}
*{box-sizing:border-box}
html{background:var(--chalk)}
body{margin:0;color:var(--ink);font:400 17px/1.5 "Bricolage Grotesque",ui-sans-serif,system-ui,sans-serif;font-optical-sizing:auto;-webkit-font-smoothing:antialiased}
.wrap{max-width:1080px;margin:0 auto;padding:0 24px}
a{color:inherit}
:focus-visible{outline:3px solid var(--cobalt);outline-offset:2px;border-radius:6px}

header{background:var(--paper);border-bottom:1px solid var(--line)}
header .wrap{display:flex;align-items:center;gap:28px;min-height:68px;flex-wrap:wrap;padding-top:10px;padding-bottom:10px}
.logo{font-weight:800;font-size:30px;letter-spacing:-.05em;color:var(--forest);text-decoration:none;line-height:1}
.logo i{font-style:normal;color:var(--sun)}
nav{display:flex;gap:22px;margin-right:auto;font-size:16px}
nav a{text-decoration:none;color:var(--muted)}nav a:hover{color:var(--ink)}
nav a.sale{color:var(--err);font-weight:600}
.who{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:14px;color:var(--muted)}
.who b{font-size:16px;color:var(--ink);font-weight:700}
.who span{padding:4px 10px;border-radius:99px;background:var(--chalk)}
.who .plan.pro{background:var(--forest);color:#fff}

.banner{background:var(--sun);color:var(--ink);font-weight:700;font-size:clamp(17px,2.2vw,21px);letter-spacing:-.01em}
.banner .wrap{padding-top:14px;padding-bottom:14px}

.hero{padding:clamp(36px,6vw,72px) 0 clamp(28px,4vw,44px)}
h1{margin:0;font-weight:800;font-size:clamp(42px,7.2vw,92px);line-height:.95;letter-spacing:-.045em;max-width:14ch;color:var(--forest);border-radius:12px}
.hero p{margin:18px 0 0;color:var(--muted);font-size:18px}

.bag{display:grid;grid-template-columns:1fr minmax(320px,400px);gap:28px;align-items:start;padding-bottom:64px}
@media (max-width:820px){.bag{grid-template-columns:1fr;gap:32px}.bag>.co{order:-1}.hero{padding:28px 0 24px}}
h2{margin:0 0 14px;font-size:22px;letter-spacing:-.02em}
.items{list-style:none;margin:0;padding:0;border-top:1px solid var(--line)}
.items li{display:grid;grid-template-columns:88px 1fr auto;gap:18px;align-items:center;padding:16px 0;border-bottom:1px solid var(--line)}
.tile{width:88px;height:88px;border-radius:18px;display:grid;place-items:center;font-size:44px}
.items b{display:block;font-size:18px}.items small{color:var(--muted);font-size:14px}
.price{font-weight:700;font-variant-numeric:tabular-nums}

.co{background:var(--paper);border:1px solid var(--line);border-radius:22px;padding:26px;transition:border-color .3s}
.co h3{margin:0;font-size:34px;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.co .note{color:var(--muted);font-size:15px;margin:4px 0 18px}
.steps{list-style:none;margin:0 0 20px;padding:0;display:grid;gap:8px}
.steps li{display:flex;align-items:center;gap:12px;padding:10px 12px;border-radius:12px;background:var(--chalk);font-size:15px}
.steps .n{width:24px;height:24px;border-radius:50%;border:1.5px solid var(--muted);display:grid;place-items:center;font-size:13px;font-weight:700;color:var(--muted);flex:none}
button{font:inherit;font-weight:700;font-size:17px;border:0;border-radius:14px;padding:16px 20px;cursor:pointer;width:100%;color:#fff;background:var(--forest)}
button:hover{filter:brightness(1.08)}button:active{transform:translateY(1px)}
.co.express{border:2px solid var(--cobalt);background:#f5f7ff;padding:25px}
.co.express h3{color:var(--cobalt-ink)}
.co.express .steps li{background:#e4e9ff;color:var(--cobalt-ink)}
.co.express .steps .n{border:0;background:var(--cobalt);color:#fff}
.co.express button{background:var(--cobalt);font-size:20px;padding:19px 20px}
.toast{margin-top:14px;min-height:1.5em;font-weight:700;font-size:16px}
.toast.ok{color:var(--ok)}.toast.err{color:var(--err)}

@keyframes pop{0%{box-shadow:0 0 0 0 rgba(45,75,255,.55)}100%{box-shadow:0 0 0 26px rgba(45,75,255,0)}}.pop{animation:pop 1s ease-out}
@keyframes flash{0%{box-shadow:inset 0 0 0 999px rgba(45,75,255,.28)}100%{box-shadow:inset 0 0 0 999px rgba(45,75,255,0)}}.flash{animation:flash 1.4s ease-out}
@media (prefers-reduced-motion:reduce){.pop,.flash{animation:none}.co{transition:none}}
@media (max-width:560px){.wrap{padding:0 16px}nav{display:none}.items li{grid-template-columns:64px 1fr auto;gap:12px}.tile{width:64px;height:64px;font-size:32px;border-radius:14px}}
</style>
<header><div class="wrap">
  <a class="logo" href="#">acme<i>.</i></a>
  <nav><a href="#">New in</a><a href="#">Shoes</a><a href="#">Socks &amp; caps</a><a class="sale" href="#">Sale</a></nav>
  <div class="who" id="acct">${accountHtml(user)}</div>
</div></header>
<div id="banner" class="banner" hidden><div class="wrap" id="bannerText"></div></div>
<main class="wrap">
  <section class="hero"><h1 id="headline"></h1><p>Free returns on every order. Ships in 2 days.</p></section>
  <section class="bag">
    <div>
      <h2>Your bag</h2>
      <ul class="items">
        <li><div class="tile" style="background:#dbe3ff">🧢</div><div><b>Club cap</b><small>Forest, one size</small></div><div class="price">$19.99</div></li>
        <li><div class="tile" style="background:#ffe3d8">🧦</div><div><b>Crew socks</b><small>White, size M</small></div><div class="price">$5.50</div></li>
        <li><div class="tile" style="background:#dcefd8">👟</div><div><b>Court sneakers</b><small>Chalk, US 9</small></div><div class="price">$42.00</div></li>
      </ul>
    </div>
    <div id="co" class="co" aria-live="polite">
      <h3 id="coTitle">$67.49</h3><div class="note" id="coNote"></div>
      <ol class="steps" id="steps"></ol>
      <button id="pay"></button><div class="toast" id="toast" role="status"></div>
    </div>
  </section>
</main>
<script>
const user=${JSON.stringify(user)};const $=id=>document.getElementById(id);let last=null;
const flash=id=>{const e=$(id);e.classList.remove('flash');void e.offsetWidth;e.classList.add('flash')};
const CLASSIC={note:"Checkout takes 4 steps",steps:["Address","Shipping","Payment","Review"],btn:"Continue to address"};
const EXPRESS={note:"Everything's saved, so you can pay right away",steps:["Ships to your saved address","Visa ending 4242","Free 2-day shipping"],btn:"Pay $67.49 in one tap"};
async function tick(){
  try{const v=await (await fetch('/api/view?user='+encodeURIComponent(user))).json();
    const b=v.banner||'';
    if(last!==null&&($('bannerText').textContent!==b||$('banner').hidden!==!b))flash('banner');
    if(last!==null&&$('headline').textContent!==v.headline)flash('headline');
    $('banner').hidden=!b;$('bannerText').textContent=b;$('headline').textContent=v.headline;
    const c=v.express?EXPRESS:CLASSIC;$('co').className='co'+(v.express?' express':'');
    $('coNote').textContent=c.note;$('pay').textContent=c.btn;
    $('steps').replaceChildren(...c.steps.map((s,i)=>{const e=document.createElement('li');e.innerHTML='<span class="n"></span><span></span>';e.firstChild.textContent=v.express?'✓':String(i+1);e.lastChild.textContent=s;return e}));
    if(last!==null&&last!==v.express){$('toast').textContent='';$('co').classList.add('pop');setTimeout(()=>$('co').classList.remove('pop'),1000)}
    last=v.express;
  }catch{}
}
$('pay').onclick=async()=>{const t=$('toast');t.className='toast';t.textContent='Processing…';
  try{const r=await fetch('/checkout?user='+encodeURIComponent(user));
    t.className='toast '+(r.ok?'ok':'err');t.textContent=r.ok?'Order placed. Thanks for shopping with acme.':'Payment didn\\'t go through. Your card wasn\\'t charged. Try again.'}
  catch{t.className='toast err';t.textContent='Can\\'t reach the store. Check your connection and try again.'}};
tick();setInterval(tick,2000);
</script>`;
}
