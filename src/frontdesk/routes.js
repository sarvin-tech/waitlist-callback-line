import { esc } from '../twiml.js';
import { startChat, chatTurn, endChat } from './chat.js';

// HTTP routes of the front desk's website chat (/demo). Returns true when it
// handled the request.
export function frontDeskRoutes({ config, frontDesk, agentFactory, log }) {
  const turns = [];
  const overCap = () => {
    const now = Date.now();
    while (turns.length && now - turns[0] > 24 * 3600 * 1000) turns.shift();
    if (turns.length >= config.chatDailyCap) return true;
    turns.push(now);
    return false;
  };
  const tokenOk = (t) => !config.chatToken || t === config.chatToken;
  const json = (send, status, obj) => send(status, 'application/json', JSON.stringify(obj));

  return async function handle(req, url, body, send) {
    const route = `${req.method} ${url.pathname}`;
    // Shareable link form: /demo/<token> (some apps drop query strings).
    const pathToken = req.method === 'GET' && /^\/demo\/[A-Za-z0-9_-]{6,64}$/.test(url.pathname) && !url.pathname.startsWith('/demo/chat') ? url.pathname.slice(6) : null;
    if (pathToken) {
      send(200, 'text/html; charset=utf-8', demoHtml(frontDesk.desk, pathToken));
      return true;
    }
    switch (route) {
      case 'GET /demo':
        send(200, 'text/html; charset=utf-8', demoHtml(frontDesk.desk, url.searchParams.get('token') || ''));
        return true;
      case 'POST /demo/chat': {
        if (!tokenOk(body.token)) return json(send, 403, { error: 'This demo link needs a valid access token.' }), true;
        if (!body.state) return json(send, 200, startChat({ frontDesk })), true;
        if (overCap()) return json(send, 429, { error: 'The demo is busy today. Please write to ' + frontDesk.desk.contactEmail + '.' }), true;
        try {
          const out = await chatTurn({ frontDesk, agentFactory, state: body.state, text: body.text, channel: body.channel, heard: body.heard, log });
          return json(send, 200, out), true;
        } catch (err) {
          log('chat turn failed', err.message);
          return json(send, 502, { error: 'Sorry, I had a problem on my side. Please try again in a moment.' }), true;
        }
      }
      case 'POST /demo/chat/end': {
        if (!tokenOk(body.token)) return json(send, 403, { error: 'bad token' }), true;
        const out = await endChat({ frontDesk, agentFactory, state: body.state, log });
        return json(send, 200, { ended: true, mail: out.mail ?? null, state: out.state }), true;
      }
      default:
        return false;
    }
  };
}

export function demoHtml(desk, token) {
  const company = esc(desk.company);
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${company} front desk</title>
<style>
:root{--ink:#14161a;--muted:#6b7078;--line:#e6e2da;--bg:#faf8f4;--card:#fff;--accent:#8a6a3b}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
.wrap{max-width:720px;margin:0 auto;padding:28px 18px 40px}
header h1{font-size:22px;margin:0;letter-spacing:.04em}header p{margin:4px 0 0;color:var(--muted);font-size:14px}
#log{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;margin-top:18px;height:58vh;min-height:320px;overflow-y:auto}
.msg{max-width:84%;padding:9px 13px;border-radius:14px;margin:6px 0;white-space:pre-wrap;word-wrap:break-word}
.agent{background:#f2eee6}.caller{background:var(--ink);color:#fff;margin-left:auto}
.note{color:var(--muted);font-size:13px;text-align:center;margin:10px 0}
form{display:flex;gap:8px;margin-top:12px}input{flex:1;font:inherit;padding:12px 14px;border:1px solid var(--line);border-radius:12px;background:#fff}
button{font:inherit;padding:11px 16px;border-radius:12px;border:1px solid var(--ink);background:var(--ink);color:#fff;cursor:pointer}
button.ghost{background:#fff;color:var(--ink)}button:disabled{opacity:.5;cursor:default}
.row{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}#mic.on{background:var(--accent);border-color:var(--accent)}
.typing{color:var(--muted);font-size:14px;margin:6px 2px}
</style>
<div class="wrap">
<header><h1>${company}</h1><p>Talk to ${esc(desk.owner)}'s assistant about e-invoicing, clinic lead follow-up or fixing an app. Type, or press Talk to speak.</p></header>
<div id="log" aria-live="polite"></div>
<form id="f"><input id="t" autocomplete="off" placeholder="Type your message" maxlength="600" aria-label="Your message"><button id="send">Send</button></form>
<div class="row"><button type="button" class="ghost" id="mic">Talk</button><button type="button" class="ghost" id="voice">Voice replies: on</button><button type="button" class="ghost" id="end">End conversation</button><button type="button" class="ghost" id="new">New conversation</button></div>
</div>
<script>
const TOKEN=${JSON.stringify(token)};
const $=(i)=>document.getElementById(i);
let state=null,busy=false,ended=false,speakOn=true;
function add(cls,text){const d=document.createElement('div');d.className='msg '+cls;d.textContent=text;$('log').appendChild(d);$('log').scrollTop=1e9}
function note(text){const d=document.createElement('div');d.className='note';d.textContent=text;$('log').appendChild(d);$('log').scrollTop=1e9}
function langOf(t){if(/[\\u0600-\\u06FF]/.test(t))return'ar';if(/[ğışĞİŞ]/.test(t))return'tr';if(/[äöüßÄÖÜ]/.test(t)&&!/[çÇ]/.test(t))return'de';if(/[çÇöÖüÜ]/.test(t))return'tr';return'en'}
function say(t){if(!speakOn||!window.speechSynthesis)return;speechSynthesis.cancel();const u=new SpeechSynthesisUtterance(t);const l=langOf(t);u.lang={ar:'ar-SA',tr:'tr-TR',de:'de-DE',en:'en-GB'}[l];const v=speechSynthesis.getVoices().find(x=>x.lang&&x.lang.toLowerCase().startsWith(l));if(v)u.voice=v;u.rate=1.02;speechSynthesis.speak(u)}
async function post(path,payload){const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:TOKEN,...payload})});let j={};try{j=await r.json()}catch{}if(!r.ok)throw new Error(j.error||('Error '+r.status));return j}
async function start(){$('log').innerHTML='';state=null;ended=false;setBusy(true);try{const j=await post('/demo/chat',{});state=j.state;add('agent',j.reply);say(j.reply)}catch(e){note(e.message)}setBusy(false)}
function setBusy(b){busy=b;$('send').disabled=b||ended;$('t').disabled=ended;const ty=document.querySelector('.typing');if(b&&!ty){const d=document.createElement('div');d.className='typing';d.textContent='typing…';$('log').appendChild(d);$('log').scrollTop=1e9}if(!b&&ty)ty.remove()}
async function send(text){if(busy||ended||!text.trim()||!state)return;if(window.speechSynthesis)speechSynthesis.cancel();add('caller',text);setBusy(true);try{const j=await post('/demo/chat',{state,text});state=j.state;setBusy(false);if(j.reply){add('agent',j.reply);say(j.reply)}if(j.ended)finish(j.mail)}catch(e){setBusy(false);note(e.message)}}
function finish(mail){ended=true;setBusy(false);note(mail&&mail.sent?'Conversation ended. A summary was sent to ${esc(desk.owner)}.':'Conversation ended.')}
$('f').onsubmit=(e)=>{e.preventDefault();const t=$('t').value;$('t').value='';send(t)};
$('end').onclick=async()=>{if(ended||!state)return;setBusy(true);try{const j=await post('/demo/chat/end',{state});state=j.state;finish(j.mail)}catch(e){setBusy(false);note(e.message)}};
$('new').onclick=start;
$('voice').onclick=()=>{speakOn=!speakOn;$('voice').textContent='Voice replies: '+(speakOn?'on':'off');if(!speakOn&&window.speechSynthesis)speechSynthesis.cancel()};
const SR=window.SpeechRecognition||window.webkitSpeechRecognition;let rec=null;
$('mic').onclick=()=>{if(!SR){note('Speech input works in Chrome or Edge. You can type instead.');return}if(rec){rec.stop();return}
 if(window.speechSynthesis)speechSynthesis.cancel();rec=new SR();const last=state&&state.history?[...state.history].reverse().find(m=>m.role==='assistant'&&m.content):null;const l=last?langOf(last.content):'en';rec.lang={ar:'ar-SA',tr:'tr-TR',de:'de-DE',en:'en-US'}[l];rec.interimResults=false;
 $('mic').classList.add('on');$('mic').textContent='Listening…';rec.onresult=(e)=>send(e.results[0][0].transcript);rec.onend=()=>{rec=null;$('mic').classList.remove('on');$('mic').textContent='Talk'};rec.onerror=()=>{};rec.start()};
window.addEventListener('pagehide',()=>{if(state&&!ended)navigator.sendBeacon('/demo/chat/end',new Blob([JSON.stringify({token:TOKEN,state})],{type:'application/json'}))});
start();
</script></html>`;
}
