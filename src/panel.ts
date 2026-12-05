// The preview panel: a small floating pill in the corner of every previewed
// page with the branch, pull request, CI checks, last commit and messages
// from the agent, plus a tab title prefix and a favicon badge so several
// previews are easy to tell apart. Runs in a shadow root and touches nothing
// else on the page. Dependency-free on purpose.
//
// Look: one sans face, hierarchy from weight and grey rather than labels,
// rows instead of boxed sections, a crisp 1px ring over layered soft shadows;
// colour only where it carries state (checks).

import { INFO_PATH } from './protocol';

export function labelColor(label: string): string {
  let hash = 0;
  for (const char of label) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 62% 52%)`;
}

export function panelScript(label: string): string {
  const config = JSON.stringify({ label, color: labelColor(label), info: INFO_PATH }).replace(/</g, '\\u003c');
  return `<script data-edgeport-panel>(${PANEL})(${config})</script>`;
}

const CSS = String.raw`
:host{all:initial}
*{box-sizing:border-box;margin:0}
.w{--fg:0 0% 9%;--bg:#fff;--sub:hsl(0 0% 45%);--faint:hsl(0 0% 62%);--line:hsl(0 0% 0%/.06);--hover:hsl(0 0% 0%/.04);--tint:hsl(0 0% 0%/.05);
--ok:#287d46;--warn:#a1600a;--bad:#b4232b;
--shadow:0 0 0 1px hsl(0 0% 0%/.06),0 1px 2px rgb(0 0 0/.04),0 12px 32px -12px rgb(0 0 0/.16),0 32px 72px -32px rgb(0 0 0/.28);
--float:0 0 0 1px hsl(0 0% 0%/.07),0 2px 4px hsl(0 0% 0%/.04),0 8px 24px -8px hsl(0 0% 0%/.14);
--ease:cubic-bezier(.23,1,.32,1);
font:14px/1.45 Inter,"Inter Fallback",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;color:hsl(var(--fg));
-webkit-font-smoothing:antialiased;font-feature-settings:"cv11","ss01";font-variant-numeric:tabular-nums}
.w.dark{--fg:0 0% 96%;--bg:hsl(0 0% 12%);--sub:hsl(0 0% 62%);--faint:hsl(0 0% 46%);--line:hsl(0 0% 100%/.07);--hover:hsl(0 0% 100%/.05);--tint:hsl(0 0% 100%/.08);
--ok:#6cc98a;--warn:#f0b45a;--bad:#f1707a;
--shadow:0 0 0 1px hsl(0 0% 100%/.08),0 1px 2px rgb(0 0 0/.3),0 12px 32px -12px rgb(0 0 0/.55),0 32px 72px -32px rgb(0 0 0/.75),inset 0 1px 0 hsl(0 0% 100%/.06);
--float:0 0 0 1px hsl(0 0% 100%/.1),0 8px 24px -8px hsl(0 0% 0%/.5)}

button{font:inherit;color:inherit;background:none;border:0;padding:0;cursor:pointer;-webkit-tap-highlight-color:transparent}
a{color:inherit;text-decoration:none}
:focus-visible{outline:2px solid hsl(var(--fg)/.5);outline-offset:2px;border-radius:8px}

.pill{display:flex;align-items:center;gap:8px;height:34px;padding:0 14px 0 12px;border-radius:999px;background:var(--bg);box-shadow:var(--float);
font-size:13px;font-weight:500;letter-spacing:-.005em;transition:transform 160ms var(--ease)}
.pill:active{transform:scale(.96)}
.pill .lb{max-width:18ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

.dot{position:relative;width:7px;height:7px;border-radius:50%;flex:none;background:hsl(var(--fg)/.25)}
.dot.ok{background:var(--ok)}.dot.bad{background:var(--bad)}.dot.run{background:var(--warn)}
.dot.run::after{content:"";position:absolute;inset:-3px;border-radius:50%;border:1.5px solid var(--warn);opacity:0;animation:ping 1.6s var(--ease) infinite}
@keyframes ping{0%{transform:scale(.6);opacity:.7}100%{transform:scale(1.5);opacity:0}}

.card{position:absolute;right:0;bottom:44px;width:min(352px,calc(100vw - 24px));max-height:min(74vh,600px);display:flex;flex-direction:column;
border-radius:18px;background:var(--bg);box-shadow:var(--shadow);overflow:hidden;transform-origin:calc(100% - 28px) 100%;
transition:opacity 200ms var(--ease),transform 200ms var(--ease),visibility 0s}
.card[hidden]{display:flex;visibility:hidden;opacity:0;transform:translateY(6px) scale(.97);pointer-events:none;transition:opacity 140ms var(--ease),transform 140ms var(--ease),visibility 0s 140ms}

.hd{display:flex;align-items:center;gap:2px;padding:14px 10px 6px 18px}
.ttl{flex:1;min-width:0;margin-right:6px}
.ttl b{display:block;font-size:15px;font-weight:600;letter-spacing:-.01em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ttl span{display:flex;align-items:center;gap:6px;font-size:12.5px;color:var(--sub);margin-top:1px}
.ic{position:relative;display:grid;place-items:center;width:30px;height:30px;border-radius:10px;color:var(--faint);transition:background 150ms var(--ease),color 150ms var(--ease),transform 150ms var(--ease)}
.ic::before{content:"";position:absolute;inset:-5px}
.ic:active{transform:scale(.92)}
.ic svg{width:16px;height:16px}
@media (hover:hover){.ic:hover{background:var(--hover);color:hsl(var(--fg))}}

.body{overflow:auto;overscroll-behavior:contain;padding:4px 6px 6px}
.rows{display:flex;flex-direction:column}
.row{display:flex;align-items:center;gap:12px;width:100%;padding:8px 12px;border-radius:12px;text-align:left;transition:background 150ms var(--ease)}
@media (hover:hover){a.row:hover,summary.row:hover{background:var(--hover)}}
.gl{display:grid;place-items:center;width:16px;height:16px;flex:none;color:var(--faint)}
.gl svg{width:16px;height:16px}
.rt{flex:1;min-width:0}
.rt .t,.rt .s{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rt .s{font-size:12.5px;color:var(--sub);margin-top:1px}
.s .ok{color:var(--ok)}.s .bad{color:var(--bad)}.s .run{color:var(--warn)}
details>summary{list-style:none;cursor:pointer}
summary::-webkit-details-marker{display:none}
.chev{width:14px;height:14px;color:var(--faint);flex:none;transition:transform 200ms var(--ease)}
details[open] .chev{transform:rotate(90deg)}
.list{padding:2px 12px 6px 40px}
.ck{display:flex;align-items:center;gap:10px;padding:4px 0;font-size:13px;color:var(--sub)}
.ck a,.ck>span:nth-child(2){flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:hsl(var(--fg))}
@media (hover:hover){.ck a:hover{text-decoration:underline;text-underline-offset:3px;text-decoration-color:hsl(var(--fg)/.3)}}

.thread{margin:6px 0 0;padding:14px 12px 4px;border-top:1px solid var(--line);display:flex;flex-direction:column;gap:12px}
.msg{max-width:100%}
.msg p{font-size:14px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}
.msg.full p{-webkit-line-clamp:unset;display:block}
.msg time{display:block;font-size:12px;color:var(--faint);margin-top:3px}
.msg.me{align-self:flex-end;max-width:86%;text-align:right}
.msg.me p{display:inline-block;text-align:left;padding:8px 12px;border-radius:16px 16px 6px 16px;background:var(--tint)}
.more{align-self:flex-start;font-size:12.5px;color:var(--sub);padding:2px 0}
@media (hover:hover){.more:hover{color:hsl(var(--fg))}}
.empty{color:var(--sub);font-size:13px;padding:8px 12px}
.thread .empty{padding:0}

.cmp{display:flex;align-items:flex-end;gap:6px;margin:6px 12px 12px;padding:5px 5px 5px 14px;border-radius:20px;background:var(--hover);box-shadow:inset 0 0 0 1px var(--line);transition:box-shadow 150ms var(--ease),background 150ms var(--ease)}
.cmp:focus-within{background:transparent;box-shadow:inset 0 0 0 1px hsl(var(--fg)/.22)}
.cmp textarea{flex:1;min-width:0;resize:none;border:0;outline:0;background:none;color:inherit;font:inherit;font-size:14px;line-height:1.45;padding:5px 0;max-height:110px}
.cmp textarea::placeholder{color:var(--faint)}
.send{display:grid;place-items:center;width:30px;height:30px;border-radius:50%;background:hsl(var(--fg));color:var(--bg);flex:none;transition:opacity 150ms var(--ease),transform 150ms var(--ease)}
.send:active{transform:scale(.9)}.send svg{width:15px;height:15px}
.cmp.empty-draft .send,.cmp.busy .send{opacity:.25}
.err{margin:-6px 18px 10px;font-size:12.5px;color:var(--bad)}.err[hidden]{display:none}
.hint{margin:4px 18px 14px;font-size:12.5px;color:var(--sub)}.hint code{font:500 12px ui-monospace,SFMono-Regular,Menlo,monospace;color:hsl(var(--fg));padding:1px 5px;border-radius:5px;background:var(--tint)}

.badge{min-width:17px;height:17px;padding:0 5px;border-radius:9px;background:hsl(var(--fg));color:var(--bg);font-size:10.5px;font-weight:600;line-height:17px;text-align:center}
.badge[hidden]{display:none}
.toast{position:absolute;right:0;bottom:44px;width:max-content;max-width:min(300px,calc(100vw - 24px));padding:10px 14px;border-radius:16px;background:var(--bg);box-shadow:var(--shadow);font-size:13.5px;line-height:1.45;cursor:pointer;
transform-origin:calc(100% - 28px) 100%;transition:opacity 200ms var(--ease),transform 300ms cubic-bezier(.34,1.56,.64,1)}
.toast[hidden]{display:block;visibility:hidden;opacity:0;transform:translateY(8px) scale(.94);pointer-events:none;transition:opacity 150ms var(--ease),transform 150ms var(--ease),visibility 0s 150ms}
.toast p{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}

@media (prefers-reduced-motion:reduce){.card,.card[hidden],.pill,.chev,.toast,.toast[hidden],.ic,.send{transition:none}.dot.run::after{animation:none}}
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
  up:'<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V3.5M4 7l4-4 4 4"/></svg>',
  pr:'<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="12.5" r="1.5"/><path d="M4.5 5v6M11.5 11V6.5a2 2 0 00-2-2H7.5M9 3l-1.5 1.5L9 6"/></svg>',
  commit:'<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="8" cy="8" r="2.5"/><path d="M1.5 8h4M10.5 8h4"/></svg>',
  check:'<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-7"/></svg>'
};

var host=d.createElement('div');host.setAttribute('data-edgeport-panel-host','');
host.style.cssText='position:fixed;right:max(12px,env(safe-area-inset-right));bottom:max(12px,env(safe-area-inset-bottom));z-index:2147483646';
var root=host.attachShadow({mode:'open'});
root.innerHTML='<style>'+CSS+'</style><div class="w"><div class="card" role="dialog" aria-label="Preview details" hidden></div><div class="toast" role="status" hidden><p></p></div><button class="pill" type="button" aria-expanded="false"><span class="dot"></span><span class="lb"></span><span class="badge" hidden></span></button></div>';
var w=root.querySelector('.w'),pill=root.querySelector('.pill'),card=root.querySelector('.card'),dot=root.querySelector('.dot'),badgeEl=root.querySelector('.badge'),toast=root.querySelector('.toast'),toastTimer,seen='';
try{seen=localStorage.getItem('edgeport-seen')||''}catch(e){}
var draft='',sending=false,showAll=false;
root.querySelector('.lb').textContent=cfg.label;

// Follow the page's theme: a .dark class (common in Tailwind sites), else the system.
var mq=matchMedia('(prefers-color-scheme: dark)');
function bgDark(){var els=[d.body,d.documentElement];for(var k=0;k<els.length;k++){if(!els[k])continue;var m=getComputedStyle(els[k]).backgroundColor.match(/[\d.]+/g);if(m&&(m.length<4||+m[3]>0.5)){return(0.2126*m[0]+0.7152*m[1]+0.0722*m[2])/255<0.5}}return null}
function theme(){var h=d.documentElement,bg=bgDark(),dark=bg!==null?bg:h.classList.contains('dark')||(!h.classList.contains('light')&&h.style.colorScheme!=='light'&&mq.matches&&!/light/.test(h.getAttribute('data-theme')||''));w.classList.toggle('dark',dark)}
theme();mq.addEventListener&&mq.addEventListener('change',theme);
new MutationObserver(theme).observe(d.documentElement,{attributes:true,attributeFilter:['class','style','data-theme']});

function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function ago(t){var s=(Date.now()-new Date(t).getTime())/1000;if(!(s>=0))return'';if(s<45)return'just now';if(s<3600)return Math.round(s/60)+'m ago';if(s<86400)return Math.round(s/3600)+'h ago';return Math.round(s/86400)+'d ago'}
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

  var sub=online?'Live':'Agent offline';
  if(i.commit&&i.commit.dirty)sub+=' · uncommitted changes';
  var h='<div class="hd"><div class="ttl"><b>'+esc(cfg.label)+'</b><span><i class="dot'+(online?' ok':'')+'"></i>'+sub+'</span></div>'+
    '<button class="ic" type="button" data-a="copy" aria-label="Copy link" title="Copy link">'+I.link+'</button>'+
    '<button class="ic" type="button" data-a="reload" aria-label="Reload" title="Reload">'+I.reload+'</button>'+
    '<button class="ic x" type="button" aria-label="Close">'+I.x+'</button></div><div class="body"><div class="rows">';

  if(i.pr){var st=i.pr.draft&&i.pr.state==='open'?'Draft':i.pr.state==='merged'?'Merged':i.pr.state==='closed'?'Closed':'Open';
    h+='<a class="row" href="'+esc(i.pr.url)+'" target="_blank" rel="noopener"><span class="gl">'+I.pr+'</span><span class="rt"><span class="t">'+esc(i.pr.title)+'</span><span class="s">#'+i.pr.number+' · <span class="'+(st==='Merged'?'ok':st==='Closed'?'bad':'')+'">'+st+'</span></span></span></a>'}

  if(i.checks&&i.checks.length){var t=tally(i.checks),parts=[],head=t.bad?(t.bad===1?'1 check failing':t.bad+' checks failing'):t.run?'Checks running':'Checks passing';
    ['bad','run','ok','skip'].forEach(function(k){if(t[k])parts.push('<span class="'+(k==='skip'?'':k)+'">'+t[k]+' '+KIND_LABEL[k]+'</span>')});
    h+='<details data-k="checks"'+(keep.checks||(keep.checks===undefined&&t.bad)?' open':'')+'><summary class="row"><span class="gl"><span class="dot '+ci+'"></span></span><span class="rt"><span class="t">'+head+'</span><span class="s">'+parts.join(' · ')+'</span></span>'+I.chev+'</summary><div class="list">';
    i.checks.slice().sort(function(a,b){var o={bad:0,run:1,ok:2,skip:3};return o[kind(a)]-o[kind(b)]}).slice(0,20).forEach(function(c){var k=kind(c);
      h+='<div class="ck"><span class="dot '+(k==='skip'?'':k)+'"></span>'+(c.url?'<a href="'+esc(c.url)+'" target="_blank" rel="noopener">'+esc(c.name)+'</a>':'<span>'+esc(c.name)+'</span>')+'<span>'+KIND_LABEL[k]+'</span></div>'});
    h+='</div></details>'}

  if(i.commit||i.branch){var c=i.commit||{},bits=[];
    if(c.at)bits.push(ago(c.at));if(i.branch)bits.push(esc(i.branch));
    var inner='<span class="gl">'+I.commit+'</span><span class="rt"><span class="t">'+esc(c.subject||i.branch)+'</span><span class="s">'+bits.join(' · ')+'</span></span>';
    h+=i.repo&&c.sha?'<a class="row" href="https://github.com/'+esc(i.repo)+'/commit/'+esc(c.sha)+'" target="_blank" rel="noopener">'+inner+'</a>':'<div class="row">'+inner+'</div>'}

  if(!i.branch&&!i.pr)h+='<div class="empty">'+(online?'Waiting for the agent to report…':'No agent is connected. Start it next to your dev server.')+'</div>';
  h+='</div>';

  var msgs=(s.messages||[]).slice().reverse();
  var thread=(s.messages||[]).map(function(m){return{text:m.text,at:m.at,me:false}}).concat((s.sent||[]).map(function(m){return{text:m.text,at:m.at,me:true,read:m.read}})).sort(function(a,b){return a.at<b.at?-1:1});
  if(thread.length||s.canWrite){
    h+='<div class="thread">';
    var shown=showAll?thread.slice(-15):thread.slice(-3);
    if(thread.length>shown.length)h+='<button class="more" type="button" data-a="more">Show '+(thread.length-shown.length)+' earlier</button>';
    shown.forEach(function(m){h+=msgHtml(m)});
    if(!thread.length)h+='<div class="empty">Messages you send here reach the agent the next time it checks in.</div>';
    h+='</div>'}

  h+='</div>';
  if(s.canWrite)h+='<form class="cmp"><textarea rows="1" maxlength="2000" placeholder="Message the agent" aria-label="Message the agent"></textarea><button class="send" type="submit" aria-label="Send">'+I.up+'</button></form><div class="err" hidden></div>';
  else if(s.info)h+='<div class="hint">To message the agent from this browser, run <code>edgeport pair</code> next to it.</div>';
  var body=card.querySelector('.body'),top=body?body.scrollTop:0,atEnd=body?body.scrollHeight-body.clientHeight-body.scrollTop<8:true,ae=root.activeElement,fk=ae&&ae.closest&&ae.closest('[data-k],[data-a]'),fsel=fk?(fk.hasAttribute('data-a')?'[data-a="'+fk.getAttribute('data-a')+'"]':'[data-k="'+fk.getAttribute('data-k')+'"] summary'):null;
  // Don't swap the DOM under someone typing (IME composition would break).
  if(root.activeElement&&root.activeElement.tagName==='TEXTAREA'&&draft)return;
  var hadFocus=root.activeElement&&root.activeElement.tagName==='TEXTAREA',sel=hadFocus?[root.activeElement.selectionStart,root.activeElement.selectionEnd]:null;
  card.innerHTML=h;
  wireComposer();
  if(hadFocus){var nt=card.querySelector('textarea');if(nt){nt.focus();nt.setSelectionRange(sel[0],sel[1])}}
  body=card.querySelector('.body');if(body)body.scrollTop=atEnd&&!fsel?body.scrollHeight:top;
  if(fsel){var nf=card.querySelector(fsel);nf&&nf.focus()}
  unread(msgs);
  card.querySelector('.x').onclick=function(){toggle(false);pill.focus()};
  var more=card.querySelector('[data-a=more]');if(more)more.onclick=function(){showAll=true;render()};
  [].forEach.call(card.querySelectorAll('.msg p'),function(p){if(p.scrollHeight>p.clientHeight+2){p.style.cursor='pointer';p.title='Show all';p.onclick=function(){p.parentNode.classList.add('full');p.style.cursor='';p.title=''}}});
  card.querySelector('[data-a=copy]').onclick=function(){var b=this;(navigator.clipboard?navigator.clipboard.writeText(location.href):Promise.reject()).then(function(){b.innerHTML=I.check;setTimeout(function(){b.innerHTML=I.link},1400)}).catch(function(){})};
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
function msgHtml(m){return'<div class="msg'+(m.me?' me':'')+'"><p>'+esc(m.text)+'</p><time>'+(m.me?(m.read?'Read':'Sent')+' · ':'')+ago(m.at)+'</time></div>'}
function wireComposer(){
  var f=card.querySelector('.cmp');if(!f)return;var ta=f.querySelector('textarea'),err=card.querySelector('.err');
  function fit(){ta.style.height='auto';ta.style.height=Math.min(ta.scrollHeight,110)+'px';f.classList.toggle('empty-draft',!ta.value.trim())}
  ta.addEventListener('input',function(){draft=ta.value;fit()});
  ta.addEventListener('keydown',function(e){if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();f.requestSubmit()}});
  f.addEventListener('submit',function(e){e.preventDefault();var text=ta.value.trim();if(!text||sending)return;sending=true;f.classList.add('busy');
    fetch(cfg.info,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-edgeport-panel':'1'},body:JSON.stringify({text:text})})
      .then(function(r){return r.json().catch(function(){return{}}).then(function(j){if(!r.ok)throw new Error(j.error||('error '+r.status));draft='';ta.value='';fit();err.hidden=true;poll()})})
      .catch(function(x){err.textContent=x.message;err.hidden=false})
      .then(function(){sending=false;f.classList.remove('busy')})});
  ta.value=draft;fit();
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
