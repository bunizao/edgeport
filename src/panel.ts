// The preview panel: a small floating pill in the corner of every previewed
// page with the branch, last commit, pull request, CI checks and messages
// from the agent, plus a tab title prefix and a favicon badge so several
// previews are easy to tell apart. Runs in a shadow root and touches nothing
// else on the page. Dependency-free on purpose.

import { INFO_PATH } from './protocol';

export function labelColor(label: string): string {
  let hash = 0;
  for (const char of label) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 70% 50%)`;
}

export function panelScript(label: string): string {
  const config = JSON.stringify({ label, color: labelColor(label), info: INFO_PATH }).replace(/</g, '\\u003c');
  return `<script data-edgeport-panel>(${PANEL})(${config})</script>`;
}

const PANEL = String.raw`function(cfg){
if(window.__edgeportPanel)return;window.__edgeportPanel=1;
var d=document,P='['+cfg.label+'] ',open=false,state={};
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

// Panel
var host=d.createElement('div');host.setAttribute('data-edgeport-panel-host','');
host.style.cssText='position:fixed;right:max(12px,env(safe-area-inset-right));bottom:max(12px,env(safe-area-inset-bottom));z-index:2147483646';
var root=host.attachShadow({mode:'open'});
root.innerHTML='<style>'+
':host{all:initial}*{box-sizing:border-box}'+
'.w{font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;color:#1d1d1f;-webkit-font-smoothing:antialiased}'+
'.pill{display:flex;align-items:center;gap:7px;height:30px;padding:0 11px 0 9px;border:0;border-radius:999px;cursor:pointer;font:inherit;font-weight:500;color:inherit;background:rgba(255,255,255,.82);box-shadow:0 0 0 .5px rgba(0,0,0,.12),0 4px 16px rgba(0,0,0,.12);-webkit-backdrop-filter:blur(14px) saturate(1.6);backdrop-filter:blur(14px) saturate(1.6)}'+
'.pill:focus-visible,a:focus-visible,.x:focus-visible{outline:2px solid #0a84ff;outline-offset:2px}'+
'.dot{width:9px;height:9px;border-radius:50%;flex:none;background:#a1a1a6}'+
'.ok{background:#30d158}.run{background:#ffd60a}.bad{background:#ff453a}'+
'.card{position:absolute;right:0;bottom:38px;width:min(320px,calc(100vw - 24px));max-height:min(70vh,520px);overflow:auto;padding:14px;border-radius:16px;background:rgba(255,255,255,.9);box-shadow:0 0 0 .5px rgba(0,0,0,.12),0 12px 40px rgba(0,0,0,.18);-webkit-backdrop-filter:blur(20px) saturate(1.6);backdrop-filter:blur(20px) saturate(1.6);transform-origin:100% 100%;transition:opacity .18s ease,transform .22s cubic-bezier(.2,.8,.2,1)}'+
'.card[hidden]{display:block;opacity:0;transform:scale(.96) translateY(4px);pointer-events:none;visibility:hidden}'+
'.hd{display:flex;align-items:center;gap:8px;margin-bottom:10px}.hd b{font-size:14px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'+
'.sw{width:10px;height:10px;border-radius:3px;flex:none}'+
'.x{border:0;background:none;color:#86868b;font:inherit;font-size:16px;line-height:1;cursor:pointer;padding:2px 4px;border-radius:6px}'+
'.row{padding:8px 0;border-top:.5px solid rgba(0,0,0,.1)}.k{font-size:11px;color:#86868b;margin-bottom:2px}'+
'.m{font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:#6e6e73}'+
'a{color:#0a66d8;text-decoration:none}a:hover{text-decoration:underline}'+
'.t{overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}'+
'.ck{display:flex;align-items:center;gap:6px;font-size:12px;margin-top:3px}.ck span:last-child{color:#86868b;margin-left:auto;white-space:nowrap}'+
'.msg{font-size:12.5px;margin-top:4px}.msg i{font-style:normal;color:#86868b;font-size:11px;margin-left:4px}'+
'.ft{font-size:11px;color:#86868b;margin-top:8px}'+
'@media (prefers-color-scheme:dark){.w{color:#f5f5f7}.pill{background:rgba(40,40,42,.82);box-shadow:0 0 0 .5px rgba(255,255,255,.14),0 4px 16px rgba(0,0,0,.4)}.card{background:rgba(36,36,38,.92);box-shadow:0 0 0 .5px rgba(255,255,255,.14),0 12px 40px rgba(0,0,0,.5)}.row{border-color:rgba(255,255,255,.12)}a{color:#4da3ff}.m{color:#a1a1a6}}'+
'@media (prefers-reduced-motion:reduce){.card{transition:none}}'+
'</style><div class="w"><div class="card" role="dialog" aria-label="edgeport preview" hidden></div><button class="pill" type="button" aria-expanded="false"><span class="dot"></span><span class="lb"></span></button></div>';
var pill=root.querySelector('.pill'),card=root.querySelector('.card'),dot=root.querySelector('.dot');
root.querySelector('.lb').textContent=cfg.label;

function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function ago(t){var s=(Date.now()-new Date(t).getTime())/1000;if(!(s>=0))return'';if(s<60)return'just now';if(s<3600)return Math.round(s/60)+' min ago';if(s<86400)return Math.round(s/3600)+' h ago';return Math.round(s/86400)+' d ago'}
function ciState(checks){if(!checks||!checks.length)return'';var bad=0,run=0;checks.forEach(function(c){if(c.status!=='completed')run++;else if(/failure|timed_out|cancelled|action_required|startup_failure/.test(c.conclusion||''))bad++});return bad?'bad':run?'run':'ok'}
function checkLabel(c){return c.status!=='completed'?(c.status==='queued'?'queued':'running'):(c.conclusion||'done').replace(/_/g,' ')}

function render(){
  var s=state,i=s.info||{},ci=ciState(i.checks);
  dot.className='dot '+(s.agentConnected===false?'':ci);
  pill.setAttribute('aria-label','edgeport preview '+cfg.label+(ci?', checks '+({ok:'passed',run:'running',bad:'failing'})[ci]:''));
  var h='<div class="hd"><span class="sw" style="background:'+cfg.color+'"></span><b>'+esc(cfg.label)+'</b><button class="x" type="button" aria-label="Close">×</button></div>';
  if(i.branch)h+='<div class="row"><div class="k">Branch</div><div class="m">'+esc(i.branch)+(i.repo?' · '+esc(i.repo):'')+'</div></div>';
  if(i.commit)h+='<div class="row"><div class="k">Last commit'+(i.commit.at?' · '+ago(i.commit.at):'')+'</div><div class="t">'+esc(i.commit.subject)+'</div><div class="m">'+esc(i.commit.sha.slice(0,7))+(i.commit.dirty?' · uncommitted changes':'')+'</div></div>';
  if(i.pr)h+='<div class="row"><div class="k">Pull request · '+esc(i.pr.draft&&i.pr.state==='open'?'draft':i.pr.state)+'</div><div class="t"><a href="'+esc(i.pr.url)+'" target="_blank" rel="noopener">#'+i.pr.number+' '+esc(i.pr.title)+'</a></div></div>';
  if(i.checks&&i.checks.length){h+='<div class="row"><div class="k">Checks</div>';i.checks.slice(0,12).forEach(function(c){var st=ciState([c]);h+='<div class="ck"><span class="dot '+st+'"></span>'+(c.url?'<a href="'+esc(c.url)+'" target="_blank" rel="noopener">'+esc(c.name)+'</a>':esc(c.name))+'<span>'+esc(checkLabel(c))+'</span></div>'});h+='</div>'}
  if(s.messages&&s.messages.length){h+='<div class="row"><div class="k">From the agent</div>';s.messages.slice(-5).reverse().forEach(function(m){h+='<div class="msg">'+esc(m.text)+'<i>'+ago(m.at)+'</i></div>'});h+='</div>'}
  h+='<div class="ft">'+(s.agentConnected===false?'Agent offline':'Served live by edgeport')+'</div>';
  card.innerHTML=h;
  card.querySelector('.x').onclick=function(){toggle(false);pill.focus()};
}
function toggle(v){open=v;card.hidden=!v;pill.setAttribute('aria-expanded',String(v));try{localStorage.setItem('edgeport-panel',v?'open':'closed')}catch(e){}if(v)poll()}
pill.onclick=function(){toggle(!open)};
root.addEventListener('keydown',function(e){if(e.key==='Escape'&&open){toggle(false);pill.focus()}});

var timer;
function poll(){clearTimeout(timer);if(d.visibilityState!=='hidden'){fetch(cfg.info,{cache:'no-store',credentials:'same-origin'}).then(function(r){return r.ok?r.json():null}).then(function(j){if(j){state=j;render()}}).catch(function(){})}timer=setTimeout(poll,open?10000:30000)}
d.addEventListener('visibilitychange',function(){if(d.visibilityState==='visible')poll()});

function mount(){if(!d.body)return setTimeout(mount,50);d.body.appendChild(host);render();toggle(open);badge();poll()}
if(d.readyState==='loading')d.addEventListener('DOMContentLoaded',mount);else mount();
}`;
