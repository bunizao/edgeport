// The preview panel: a small floating pill in the corner of every previewed
// page with the branch, pull request, CI checks, last commit and messages
// to and from the agent (sending needs Cloudflare Access: see inbox.ts), plus a tab title prefix and a favicon badge so several
// previews are easy to tell apart. Runs in a shadow root and touches nothing
// else on the page. Dependency-free on purpose.
//
// Look: monochrome surfaces, a crisp 1px ring over layered soft shadows,
// Inter for reading and a mono face for names and numbers; colour only where
// it carries state (checks) or identity (the label swatch). Uses the page's
// fonts when it has them and system fonts otherwise.

import { INBOX_PATH, INFO_PATH } from './protocol';

export function labelColor(label: string): string {
  let hash = 0;
  for (const char of label) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 62% 52%)`;
}

export function panelScript(label: string): string {
  const config = JSON.stringify({ label, color: labelColor(label), info: INFO_PATH, inbox: INBOX_PATH }).replace(/</g, '\\u003c');
  return `<script data-edgeport-panel>(${PANEL})(${config})</script>`;
}

const CSS = String.raw`
:host{all:initial}
*{box-sizing:border-box;margin:0}
.w{--fg:0 0% 0%;--bg:#fff;--sub:hsl(0 0% 40%);--line:hsl(0 0% 0%/.07);--ring:hsl(0 0% 0%/.08);--hover:hsl(0 0% 0%/.04);
--ok:#287d46;--warn:#a1600a;--bad:#b4232b;
--shadow:0 0 0 1px hsl(0 0% 0%/.04),0 1px 2px rgb(0 0 0/.04),0 10px 28px -12px rgb(0 0 0/.14),0 28px 64px -28px rgb(0 0 0/.3);
--float:0 0 0 1px hsl(0 0% 0%/.06),0 4px 16px hsl(0 0% 0%/.08);
--ease:cubic-bezier(.23,1,.32,1);
--sans:Inter,"Inter Fallback",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
--mono:"Paper Mono","Paper Mono Fallback",ui-monospace,SFMono-Regular,Menlo,monospace;
font:13px/1.45 var(--sans);color:hsl(var(--fg));-webkit-font-smoothing:antialiased;font-feature-settings:"cv11","ss01"}
.w.dark{--fg:0 0% 100%;--bg:hsl(0 0% 11%);--sub:hsl(0 0% 58%);--line:hsl(0 0% 100%/.08);--ring:hsl(0 0% 100%/.1);--hover:hsl(0 0% 100%/.05);
--ok:#6cc98a;--warn:#f0b45a;--bad:#f1707a;
--shadow:0 0 0 1px hsl(0 0% 100%/.06),0 1px 2px rgb(0 0 0/.3),0 10px 28px -12px rgb(0 0 0/.5),0 28px 64px -28px rgb(0 0 0/.7),inset 0 1px 0 hsl(0 0% 100%/.05);
--float:0 0 0 1px hsl(0 0% 100%/.1),0 4px 16px hsl(0 0% 0%/.4)}

button{font:inherit;color:inherit;background:none;border:0;cursor:pointer;-webkit-tap-highlight-color:transparent}
a{color:inherit;text-decoration:none}
:focus-visible{outline:2px solid hsl(var(--fg));outline-offset:2px;border-radius:6px}

.pill{display:flex;align-items:center;gap:8px;height:32px;padding:0 12px 0 10px;border-radius:999px;background:var(--bg);box-shadow:var(--float);
font:500 12px/1 var(--mono);letter-spacing:0;transition:transform 150ms var(--ease)}
.pill:active{transform:scale(.96)}
.pill .lb{max-width:16ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

.dot{position:relative;width:8px;height:8px;border-radius:50%;flex:none;background:hsl(var(--fg)/.28)}
.dot.ok{background:var(--ok)}.dot.bad{background:var(--bad)}
.dot.run{background:var(--warn)}
.dot.run::after{content:"";position:absolute;inset:-3px;border-radius:50%;border:1.5px solid var(--warn);opacity:0;animation:ping 1.6s var(--ease) infinite}
@keyframes ping{0%{transform:scale(.6);opacity:.7}100%{transform:scale(1.5);opacity:0}}

.card{position:absolute;right:0;bottom:42px;width:min(340px,calc(100vw - 24px));max-height:min(72vh,560px);display:flex;flex-direction:column;
border-radius:14px;background:var(--bg);box-shadow:var(--shadow);overflow:hidden;transform-origin:calc(100% - 24px) 100%;
transition:opacity 200ms var(--ease),transform 200ms var(--ease),visibility 0s}
.card[hidden]{display:flex;visibility:hidden;opacity:0;transform:translateY(6px) scale(.97);pointer-events:none;transition:opacity 150ms var(--ease),transform 150ms var(--ease),visibility 0s 150ms}

.hd{display:flex;align-items:center;gap:10px;padding:12px 10px 12px 14px;border-bottom:1px solid var(--line)}
.sw{width:10px;height:10px;border-radius:3px;flex:none;box-shadow:inset 0 0 0 1px hsl(0 0% 0%/.12)}
.ttl{flex:1;min-width:0}
.ttl b{display:block;font:600 13px/1.3 var(--mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ttl span{display:flex;align-items:center;gap:6px;font-size:11.5px;color:var(--sub);margin-top:1px}
.live{width:6px;height:6px;border-radius:50%;background:var(--ok)}.live.off{background:hsl(var(--fg)/.3)}
.ic{display:grid;place-items:center;width:28px;height:28px;border-radius:8px;color:var(--sub);transition:background 150ms var(--ease),color 150ms var(--ease)}
.ic:hover{background:var(--hover);color:hsl(var(--fg))}
.ic svg{width:15px;height:15px}

.body{overflow:auto;overscroll-behavior:contain;padding:4px 0}
.sec{padding:10px 14px}
.sec+.sec{border-top:1px solid var(--line)}
.k{font:500 10.5px/1 var(--mono);text-transform:uppercase;letter-spacing:.04em;color:var(--sub);margin-bottom:6px;display:flex;align-items:center;gap:6px}
.one{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.m{font:12px/1.4 var(--mono);color:var(--sub)}
.pr{display:flex;align-items:baseline;gap:6px;border-radius:8px;margin:-4px -6px;padding:4px 6px;transition:background 150ms var(--ease)}
.pr:hover{background:var(--hover)}
.pr .n{font:500 12px/1 var(--mono);color:var(--sub);flex:none}
.tag{font:500 10.5px/1 var(--mono);padding:3px 6px;border-radius:6px;background:var(--hover);color:var(--sub);flex:none}
.tag.ok{color:var(--ok)}.tag.bad{color:var(--bad)}.tag.warn{color:var(--warn)}

details{margin:0 -6px}
summary{list-style:none;display:flex;align-items:center;gap:8px;padding:5px 6px;border-radius:8px;cursor:pointer;transition:background 150ms var(--ease)}
summary::-webkit-details-marker{display:none}
summary:hover{background:var(--hover)}
summary .sum{flex:1;min-width:0}
.chev{width:12px;height:12px;color:var(--sub);flex:none;transition:transform 200ms var(--ease)}
details[open] .chev{transform:rotate(90deg)}
.list{padding:2px 6px 2px 22px}
.ck{display:flex;align-items:center;gap:8px;padding:3px 0;font-size:12.5px}
.ck a,.ck>span:nth-child(2){flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ck a:hover{text-decoration:underline;text-underline-offset:2px}
.ck i{font:11px/1 var(--mono);font-style:normal;color:var(--sub);flex:none}
.bar{display:flex;height:4px;border-radius:2px;overflow:hidden;gap:2px;margin:2px 0 0}
.bar span{display:block;height:100%}

.msg{display:flex;gap:8px;align-items:baseline}
.msg p{flex:1;min-width:0;font-size:13px;line-height:1.45;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.msg time,.ago{font:11px/1 var(--mono);color:var(--sub);flex:none}
.msg+.msg{margin-top:8px}

.acts{display:flex;gap:6px;padding:10px 14px 12px;border-top:1px solid var(--line)}
.act{flex:1;display:flex;align-items:center;justify-content:center;gap:6px;height:30px;border-radius:8px;font-size:12px;font-weight:500;box-shadow:0 0 0 1px var(--ring);transition:background 150ms var(--ease),transform 150ms var(--ease)}
.act:hover{background:var(--hover)}.act:active{transform:scale(.97)}
.act svg{width:13px;height:13px;color:var(--sub)}
.empty{color:var(--sub);font-size:12.5px}
.badge{min-width:16px;height:16px;padding:0 4px;border-radius:8px;background:hsl(var(--fg));color:var(--bg);font:600 10px/16px var(--mono);text-align:center}
.badge[hidden]{display:none}
.toast{position:absolute;right:0;bottom:42px;width:max-content;max-width:min(300px,calc(100vw - 24px));padding:9px 12px;border-radius:12px;background:var(--bg);box-shadow:var(--shadow);font-size:12.5px;line-height:1.4;cursor:pointer;
transform-origin:calc(100% - 24px) 100%;transition:opacity 200ms var(--ease),transform 300ms cubic-bezier(.34,1.56,.64,1)}
.toast[hidden]{display:block;visibility:hidden;opacity:0;transform:translateY(8px) scale(.94);pointer-events:none;transition:opacity 150ms var(--ease),transform 150ms var(--ease),visibility 0s 150ms}
.toast p{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
a.m:hover{color:hsl(var(--fg));text-decoration:underline;text-underline-offset:2px}

.view{display:flex;flex-direction:column;min-height:0;flex:1}
.msg.me p b{font-weight:600;margin-right:4px}
.cp{padding:10px 14px;border-top:1px solid var(--line)}
.cp[hidden],.box[hidden]{display:none}
.box{display:flex;align-items:flex-end;gap:6px;padding:4px 4px 4px 10px;border-radius:10px;box-shadow:0 0 0 1px var(--ring);transition:box-shadow 150ms var(--ease)}
.box:focus-within{box-shadow:0 0 0 1px hsl(var(--fg)/.5)}
.box textarea{flex:1;min-width:0;border:0;outline:0;resize:none;background:none;color:inherit;font:13px/1.45 var(--sans);padding:4px 0;max-height:96px;field-sizing:content}
.box textarea::placeholder{color:var(--sub)}
.send{display:grid;place-items:center;width:28px;height:28px;border-radius:8px;flex:none;background:hsl(var(--fg));color:var(--bg);transition:opacity 150ms var(--ease),transform 150ms var(--ease)}
.send:active{transform:scale(.94)}.send:disabled{opacity:.25;cursor:default}
.send svg{width:14px;height:14px}
.hint{font-size:11.5px;color:var(--sub);margin-top:6px}
.hint.err{color:var(--bad)}
.hint:empty{display:none}
.lock{font-size:12px;color:var(--sub);display:flex;gap:8px;align-items:flex-start}
.lock svg{width:14px;height:14px;flex:none;margin-top:1px}
.lock code{font:11.5px/1.4 var(--mono)}
@media (prefers-reduced-motion:reduce){.card,.card[hidden],.pill,.chev,.toast,.toast[hidden]{transition:none}.dot.run::after{animation:none}}
`;

const PANEL = String.raw`function(cfg){
if(window.__edgeportPanel)return;window.__edgeportPanel=1;
var d=document,P='['+cfg.label+'] ',open=false,state={},CSS=__CSS__;
try{open=localStorage.getItem('edgeport-panel')==='open'}catch(e){}

// Tab title: keep the prefix even when the page changes its title.
function fixTitle(){var t=d.querySelector('title');if(t&&t.text.indexOf(P)!==0)t.text=P+t.text}
fixTitle();
new MutationObserver(fixTitle).observe(d.documentElement,{subtree:true,childList:true,characterData:true});

// Favicon: the page's icon with a dot in the label's colour.
function badge(){
  var links=[].slice.call(d.querySelectorAll('link[rel~="icon"]')).filter(function(l){return !l.hasAttribute('data-edgeport-icon')});
  var src=links.length?links[links.length-1].href:'/favicon.ico';
  var c=d.createElement('canvas');c.width=c.height=64;var g=c.getContext('2d');if(!g)return;
  function finish(){
    g.beginPath();g.arc(48,48,15,0,7);g.fillStyle='#fff';g.fill();
    g.beginPath();g.arc(48,48,11,0,7);g.fillStyle=cfg.color;g.fill();
    var url;try{url=c.toDataURL('image/png')}catch(e){return}
    links.forEach(function(l){l.parentNode&&l.parentNode.removeChild(l)});
    var mine=d.querySelector('link[data-edgeport-icon]')||d.createElement('link');
    mine.rel='icon';mine.setAttribute('data-edgeport-icon','');mine.href=url;d.head.appendChild(mine);
  }
  var img=new Image();
  img.onload=function(){try{g.drawImage(img,0,0,64,64)}catch(e){}finish()};
  img.onerror=function(){g.fillStyle=cfg.color;g.beginPath();g.roundRect?g.roundRect(4,4,56,56,14):g.rect(4,4,56,56);g.fill();
    g.fillStyle='#fff';g.font='600 34px system-ui,sans-serif';g.textAlign='center';g.textBaseline='middle';g.fillText((cfg.label[0]||'e').toUpperCase(),32,34);finish()};
  img.src=src;
}

var I={
  x:'<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
  chev:'<svg class="chev" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 2.5L8 6l-3.5 3.5"/></svg>',
  link:'<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 9.5l3-3M7 4.5l1-1a2.8 2.8 0 014 4l-1 1M9 11.5l-1 1a2.8 2.8 0 01-4-4l1-1"/></svg>',
  ext:'<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3h4v4M13 3L7.5 8.5M11 9.5V13H3V5h3.5"/></svg>',
  reload:'<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13 8a5 5 0 11-1.5-3.6M13 3v3h-3"/></svg>',
  send:'<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V3M3.5 7.5L8 3l4.5 4.5"/></svg>',
  lock:'<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 015 0v2"/></svg>',
  check:'<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-7"/></svg>'
};

var host=d.createElement('div');host.setAttribute('data-edgeport-panel-host','');
host.style.cssText='position:fixed;right:max(12px,env(safe-area-inset-right));bottom:max(12px,env(safe-area-inset-bottom));z-index:2147483646';
var root=host.attachShadow({mode:'open'});
root.innerHTML='<style>'+CSS+'</style><div class="w"><div class="card" role="dialog" aria-label="Preview details" hidden><div class="view"></div><form class="cp" hidden><div class="box"><textarea rows="1" maxlength="1000" placeholder="Message the agent…" aria-label="Message the agent"></textarea><button class="send" type="submit" aria-label="Send" disabled></button></div><div class="hint" aria-live="polite"></div></form><div class="foot"></div></div><div class="toast" role="status" hidden><p></p></div><button class="pill" type="button" aria-expanded="false"><span class="dot"></span><span class="lb"></span><span class="badge" hidden></span></button></div>';
var w=root.querySelector('.w'),pill=root.querySelector('.pill'),card=root.querySelector('.card'),dot=root.querySelector('.dot'),badgeEl=root.querySelector('.badge'),toast=root.querySelector('.toast'),toastTimer,seen='',view=root.querySelector('.view'),foot=root.querySelector('.foot'),cp=root.querySelector('.cp'),ta=cp.querySelector('textarea'),sendBtn=cp.querySelector('.send'),hint=cp.querySelector('.hint'),sending=false;
sendBtn.innerHTML=I.send;
try{seen=localStorage.getItem('edgeport-seen')||''}catch(e){}
root.querySelector('.lb').textContent=cfg.label;

// Follow the page's theme: a .dark class (common in Tailwind sites), else the system.
var mq=matchMedia('(prefers-color-scheme: dark)');
function bgDark(){var els=[d.body,d.documentElement];for(var k=0;k<els.length;k++){if(!els[k])continue;var m=getComputedStyle(els[k]).backgroundColor.match(/[\d.]+/g);if(m&&(m.length<4||+m[3]>0.5)){return(0.2126*m[0]+0.7152*m[1]+0.0722*m[2])/255<0.5}}return null}
function theme(){var h=d.documentElement,bg=bgDark(),dark=bg!==null?bg:h.classList.contains('dark')||(!h.classList.contains('light')&&h.style.colorScheme!=='light'&&mq.matches&&!/light/.test(h.getAttribute('data-theme')||''));w.classList.toggle('dark',dark)}
theme();mq.addEventListener&&mq.addEventListener('change',theme);
new MutationObserver(theme).observe(d.documentElement,{attributes:true,attributeFilter:['class','style','data-theme']});

function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function ago(t){var s=(Date.now()-new Date(t).getTime())/1000;if(!(s>=0))return'';if(s<45)return'now';if(s<3600)return Math.round(s/60)+'m';if(s<86400)return Math.round(s/3600)+'h';return Math.round(s/86400)+'d'}
function kind(c){if(c.status!=='completed')return'run';if(/failure|timed_out|cancelled|action_required|startup_failure/.test(c.conclusion||''))return'bad';if(/skipped|neutral|stale/.test(c.conclusion||''))return'skip';return'ok'}
function tally(checks){var t={ok:0,run:0,bad:0,skip:0};(checks||[]).forEach(function(c){t[kind(c)]++});return t}
function overall(checks){if(!checks||!checks.length)return'';var t=tally(checks);return t.bad?'bad':t.run?'run':'ok'}
var KIND_LABEL={ok:'passed',run:'running',bad:'failed',skip:'skipped'};
var KIND_COLOR={ok:'var(--ok)',run:'var(--warn)',bad:'var(--bad)',skip:'hsl(var(--fg)/.18)'};

function render(){
  var s=state,i=s.info||{},ci=overall(i.checks),online=s.agentConnected!==false,keep={};
  [].forEach.call(card.querySelectorAll('details[data-k]'),function(el){keep[el.getAttribute('data-k')]=el.open});
  dot.className='dot '+(online?ci:'');
  pill.setAttribute('aria-label','Preview '+cfg.label+(ci?', checks '+KIND_LABEL[ci]:'')+(online?'':', agent offline'));

  var h='<div class="hd"><span class="sw" style="background:'+cfg.color+'"></span><div class="ttl"><b>'+esc(cfg.label)+'</b><span><i class="live'+(online?'':' off')+'"></i>'+(online?'Live':'Agent offline')+(i.commit&&i.commit.dirty?' · uncommitted changes':'')+'</span></div><button class="ic x" type="button" aria-label="Close">'+I.x+'</button></div><div class="body">';

  if(i.pr){var st=i.pr.draft&&i.pr.state==='open'?'draft':i.pr.state;
    h+='<div class="sec"><div class="k">Pull request</div><a class="pr" href="'+esc(i.pr.url)+'" target="_blank" rel="noopener"><span class="n">#'+i.pr.number+'</span><span class="one" style="flex:1">'+esc(i.pr.title)+'</span><span class="tag'+(st==='merged'?' ok':st==='closed'?' bad':'')+'">'+esc(st)+'</span></a></div>'}

  if(i.checks&&i.checks.length){var t=tally(i.checks),n=i.checks.length,parts=[];
    ['bad','run','ok','skip'].forEach(function(k){if(t[k])parts.push(t[k]+' '+KIND_LABEL[k])});
    h+='<div class="sec"><div class="k">Checks</div><details data-k="checks"'+(keep.checks||(keep.checks===undefined&&t.bad)?' open':'')+'><summary>'+I.chev+'<span class="sum"><span class="one" style="display:block">'+parts.join(' · ')+'</span><span class="bar">';
    ['ok','run','bad','skip'].forEach(function(k){if(t[k])h+='<span style="flex:'+t[k]+';background:'+KIND_COLOR[k]+'"></span>'});
    h+='</span></span></summary><div class="list">';
    i.checks.slice().sort(function(a,b){var o={bad:0,run:1,ok:2,skip:3};return o[kind(a)]-o[kind(b)]}).slice(0,20).forEach(function(c){var k=kind(c);
      h+='<div class="ck"><span class="dot '+(k==='skip'?'':k)+'"></span>'+(c.url?'<a href="'+esc(c.url)+'" target="_blank" rel="noopener">'+esc(c.name)+'</a>':'<span>'+esc(c.name)+'</span>')+'<i>'+KIND_LABEL[k]+'</i></div>'});
    h+='</div></details></div>'}

  if(i.branch||i.commit){
    h+='<div class="sec"><div class="k">Branch</div><details data-k="commit"'+(keep.commit?' open':'')+'><summary>'+I.chev+'<span class="sum one m">'+esc(i.branch||'')+'</span>'+(i.commit&&i.commit.at?'<span class="ago">'+ago(i.commit.at)+'</span>':'')+'</summary><div class="list">';
    if(i.commit)h+='<div style="font-size:12.5px">'+esc(i.commit.subject)+'</div><div class="m" style="margin-top:2px">'+esc(i.commit.sha.slice(0,7))+(i.repo?' · '+esc(i.repo):'')+'</div>';
    h+='</div></details></div>'}

  var msgs=(s.messages||[]).slice().reverse(),me=(s.compose||{}).from;
  var thread=msgs.map(function(m){return{text:m.text,at:m.at}}).concat((s.inbox||[]).map(function(m){return{text:m.text,at:m.at,from:m.from,read:m.read}})).sort(function(a,b){return a.at<b.at?1:-1});
  if(thread.length){
    // Oldest first, so the newest sits right above the composer.
    h+='<div class="sec"><div class="k">Messages</div>';
    if(thread.length>3){h+='<details data-k="msgs"'+(keep.msgs?' open':'')+' style="margin-bottom:6px"><summary>'+I.chev+'<span class="sum m">'+(thread.length-3)+' earlier</span></summary><div class="list">';thread.slice(3,20).reverse().forEach(function(m){h+=msgHtml(m,me)});h+='</div></details>'}
    thread.slice(0,3).reverse().forEach(function(m){h+=msgHtml(m,me)});
    h+='</div>'}

  if(!i.branch&&!thread.length)h+='<div class="sec empty">'+(online?'Waiting for the agent to report…':'No agent is connected. Start it next to your dev server.')+'</div>';

  h+='</div>';
  var acts='<div class="acts">'+(i.pr?'<a class="act" href="'+esc(i.pr.url)+'" target="_blank" rel="noopener">'+I.ext+'PR</a>':'')+'<button class="act" type="button" data-a="copy">'+I.link+'<span>Copy link</span></button><button class="act" type="button" data-a="reload">'+I.reload+'Reload</button></div>';
  var body=view.querySelector('.body'),top=body?body.scrollTop:0,ae=root.activeElement,fk=ae&&ae.closest&&ae.closest('[data-k],[data-a]'),fsel=fk?(fk.hasAttribute('data-a')?'[data-a="'+fk.getAttribute('data-a')+'"]':'[data-k="'+fk.getAttribute('data-k')+'"] summary'):null;
  view.innerHTML=h;foot.innerHTML=acts;composer(s.compose,online);
  body=view.querySelector('.body');if(body)body.scrollTop=top;
  if(fsel){var nf=card.querySelector(fsel);nf&&nf.focus()}
  unread(msgs);
  card.querySelector('.x').onclick=function(){toggle(false);pill.focus()};
  card.querySelector('[data-a=copy]').onclick=function(){var b=this;(navigator.clipboard?navigator.clipboard.writeText(location.href):Promise.reject()).then(function(){b.innerHTML=I.check+'<span>Copied</span>';setTimeout(function(){b.innerHTML=I.link+'<span>Copy link</span>'},1400)}).catch(function(){})};
  card.querySelector('[data-a=reload]').onclick=function(){location.reload()};
}
function unread(msgs){
  var latest=msgs[0];
  if(open){if(latest){seen=latest.at;try{localStorage.setItem('edgeport-seen',seen)}catch(e){}}badgeEl.hidden=true;return}
  var n=msgs.filter(function(m){return m.at>seen}).length;
  badgeEl.hidden=!n;badgeEl.textContent=n>9?'9+':String(n);
  if(n&&latest&&latest.at!==toast.getAttribute('data-at')){toast.setAttribute('data-at',latest.at);toast.querySelector('p').textContent=latest.text;toast.hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(function(){toast.hidden=true},6000)}
}
toast.onclick=function(){toast.hidden=true;toggle(true)};
function msgHtml(m,me){
  if(!m.from)return'<div class="msg"><p>'+esc(m.text)+'</p><time>'+ago(m.at)+'</time></div>';
  return'<div class="msg me"><p><b>'+(m.from===me?'You':esc(m.from))+'</b>'+esc(m.text)+'</p><time title="'+(m.read?'Read by the agent':'Not read yet')+'">'+(m.read?'read · ':'')+ago(m.at)+'</time></div>'}

// Composer: lives outside the re-rendered view so typing survives polling.
function composer(c,online){
  if(!c){cp.hidden=true;return}
  cp.hidden=false;
  var lock=cp.querySelector('.lock'),box=cp.querySelector('.box');
  if(!c.enabled){box.hidden=true;if(!lock){lock=d.createElement('div');lock.className='lock';cp.insertBefore(lock,hint)}lock.innerHTML=I.lock+'<span>'+esc(c.reason).replace(/(edgeport setup --access \S+)/,'<code>$1</code>')+'</span>';return}
  box.hidden=false;if(lock)lock.remove();
  if(!sending&&!hint.classList.contains('err'))hint.textContent=online?'':'The agent is offline; it gets this when it next reads its inbox.';
}
function sync(){sendBtn.disabled=sending||!ta.value.trim()}
ta.addEventListener('input',function(){if(hint.classList.contains('err')){hint.className='hint';hint.textContent=''}sync()});
ta.addEventListener('keydown',function(e){if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){e.preventDefault();send()}});
cp.addEventListener('submit',function(e){e.preventDefault();send()});
function send(){
  var text=ta.value.trim();if(!text||sending)return;sending=true;sync();hint.className='hint';hint.textContent='Sending…';
  fetch(cfg.inbox,{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'content-type':'application/json','x-edgeport-panel':'1'},body:JSON.stringify({text:text})})
    .then(function(r){return r.json().catch(function(){return{}}).then(function(j){if(!r.ok)throw new Error(j.error||('HTTP '+r.status));ta.value='';hint.textContent=''})})
    .catch(function(err){hint.className='hint err';hint.textContent=err.message})
    .then(function(){sending=false;sync();poll()});
}

function toggle(v){open=v;card.hidden=!v;if(v){toast.hidden=true;render()}pill.setAttribute('aria-expanded',String(v));try{localStorage.setItem('edgeport-panel',v?'open':'closed')}catch(e){}if(v)poll()}
pill.onclick=function(){toggle(!open)};
root.addEventListener('keydown',function(e){if(e.key==='Escape'&&open){toggle(false);pill.focus()}});
d.addEventListener('pointerdown',function(e){if(open&&e.composedPath().indexOf(host)<0)toggle(false)});

var timer;
function poll(){clearTimeout(timer);if(d.visibilityState!=='hidden'){fetch(cfg.info,{cache:'no-store',credentials:'same-origin'}).then(function(r){return r.ok?r.json():null}).then(function(j){if(j){state=j;render()}}).catch(function(){})}timer=setTimeout(poll,open?10000:30000)}
d.addEventListener('visibilitychange',function(){if(d.visibilityState==='visible')poll()});

function mount(){if(!d.body)return setTimeout(mount,50);d.body.appendChild(host);render();toggle(open);badge();poll()}
if(d.readyState==='loading')d.addEventListener('DOMContentLoaded',mount);else mount();
}`.replace('__CSS__', JSON.stringify(CSS.replace(/\n/g, '')));
