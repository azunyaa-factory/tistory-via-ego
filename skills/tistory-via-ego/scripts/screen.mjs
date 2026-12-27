// 블로그와 기간을 적고 결과를 보는 화면. 이 컴퓨터에서만 열린다. 판단은 대화 중인 AI가 한다.
// node screen.mjs <자료 폴더> open [trash]   화면을 연다. trash면 댓글을 골라 휴지통으로 옮겨 달라고 할 수 있다
// node screen.mjs <자료 폴더> next           화면에서 온 일이 생길 때까지 기다렸다가 내용을 보여 준다
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Box } from './comments.mjs';

const LIMIT = 100;            // 한 번 조사할 때 읽는 댓글 수. 더 있으면 화면에서 이어 보기를 누른다
const IDLE = 15 * 60000;      // 화면을 닫고 이만큼 지나면 스스로 끝난다
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const place = (folder) => path.join(folder, 'screen.json');
const remember = (folder) => { try { return JSON.parse(fs.readFileSync(place(folder), 'utf8')); } catch { return {}; } };

export async function openScreen({ folder, trash = false, first = {} }) {
  fs.mkdirSync(folder, { recursive: true });
  const key = randomBytes(12).toString('hex');
  let last = remember(folder).last ?? first; // 지난번에 적은 것, 없으면 설정값
  let box = null, phase = 'form', error = '', job = null, goal = 0, askedAt = 0, seen = Date.now(), read = 0;

  // 이번 기간의 방문자 댓글과 지금까지의 추정, 판정
  const rows = () => {
    const known = box.comments(), guesses = box.guesses(), labels = box.labels(), gone = box.trashed();
    return [...known.values()].filter((r) => !r.owner && r.written >= box.since && !gone.has(r.id)).map((r) => ({ ...r, guess: guesses.get(r.id), label: labels.get(r.id) }));
  };
  const open = (list) => list.filter((r) => !r.guess && !r.label).length;
  const ask = (type, text) => { job = { type, text }; askedAt = Date.now(); };
  const judge = async () => ask('judge', `${await box.packet()}\n\n[할 일] 위 댓글을 모두 판단해 저장한 다음, 다시 next를 실행한다.\n자료 폴더: ${folder}\n블로그: ${box.blog}\n시작일: ${box.since}`);
  // AI가 저장한 추정은 파일로 들어온다. 이번 묶음이 끝났으면 다음 묶음을 맡기거나 결과를 보여 준다
  let moving = false, handed = Infinity;
  const advance = async () => {
    if (phase !== 'judge' || job || moving) return;
    moving = true;
    try {
      const n = open(rows());
      if (n <= goal) phase = 'result';
      else if (n < handed) await judge();
    } finally { moving = false; }
  };
  const start = async ({ blog, since, posts }) => {
    box = new Box({ folder, blog, since, posts });
    last = { blog: new URL(box.blog).host, since: box.since, posts: box.posts };
    fs.writeFileSync(place(folder), JSON.stringify({ ...remember(folder), last }));
    phase = 'read'; read = 0; error = ''; job = null; handed = Infinity;
    for (let c; !c || c.left;) { c = await box.collect({ seconds: 5 }); read += c.read; if (!c.read && c.left) throw new Error('티스토리가 잠시 막았습니다. 몇 분 뒤에 다시 눌러 주세요.'); }
    goal = Math.max(0, open(rows()) - LIMIT);
    phase = 'judge';
  };
  const state = async () => {
    if (!box || phase === 'form') return { phase, error, last, trash };
    const list = rows();
    const show = [];
    for (const r of list.filter((x) => x.guess).sort((a, b) => b.guess.score - a.guess.score || a.id - b.id)) {
      const cached = box.json(`cache/${r.post}.json`, null);
      show.push({ id: r.id, post: r.post, title: cached?.title || `글 ${r.post}`, name: r.name, written: r.written, text: r.text, score: Number(r.guess.score), why: r.guess.why, verdict: r.label?.verdict ?? '' });
    }
    return { phase, error, last, trash, blog: box.blog, since: box.since, posts: box.posts, read, total: list.length, left: open(list), todo: Math.max(0, open(list) - goal),
      quiet: Boolean(job) && Date.now() - askedAt > 15000, rows: phase === 'result' ? show : [] };
  };
  const actions = {
    start: async (b) => {
      if (phase === 'read' || phase === 'judge') return;
      const run = start(b); // 주소나 날짜가 틀리면 여기서 바로 던진다
      run.catch((e) => { phase = 'form'; error = e.message; });
      await Promise.race([run, wait(50)]);
    },
    more: () => { goal = Math.max(0, open(rows()) - LIMIT); handed = Infinity; phase = 'judge'; },
    back: () => { phase = 'form'; job = null; error = ''; },
    label: (b) => box.saveLabels([{ id: b.id, verdict: b.verdict, sure: '짐작', why: '화면에서 고름' }]),
    trash: (b) => {
      if (!trash) throw new Error('이 도구는 댓글을 지우지 않습니다.');
      const known = box.comments(), ids = [...new Set(b.ids)];
      if (!ids.length || ids.some((id) => !known.has(id) || known.get(id).owner)) throw new Error('댓글을 다시 골라 주세요.');
      ask('trash', `[할 일] 사용자가 화면에서 휴지통으로 옮길 댓글 ${ids.length}개를 골랐다. 아직 옮기지 않았다.\n블로그: ${box.blog}\n자료 폴더: ${folder}\nids: ${JSON.stringify(ids)}\n문서의 '휴지통으로 옮기기' 순서대로 하고, 다시 next를 실행한다.`);
    },
  };

  const server = http.createServer(async (q, a) => {
    const send = (code, type, body) => { a.writeHead(code, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'SAMEORIGIN' }); a.end(body); };
    const name = q.url.startsWith(`/${key}/`) ? q.url.slice(key.length + 2) : null;
    if (name === null || q.headers.host !== `127.0.0.1:${server.address().port}`) return send(404, 'text/plain', '');
    try {
      if (name === 'next' || name === 'next?new') { // AI가 기다리는 자리
        if (name === 'next?new') handed = Infinity; // 받기만 하고 저장하지 않은 묶음은 다시 준다
        await advance();
        const given = job; job = null;
        if (given?.type === 'judge') handed = open(rows());
        return send(200, 'application/json', JSON.stringify(given));
      }
      seen = Date.now();
      if (name === '') return send(200, 'text/html', PAGE);
      if (name === 'state') { await advance(); return send(200, 'application/json', JSON.stringify(await state())); }
      if (q.method === 'POST' && Object.hasOwn(actions, name) && q.headers['content-type'] === 'application/json') {
        let text = ''; for await (const part of q) { text += part; if (text.length > 1e5) throw new Error('내용이 너무 깁니다.'); }
        await actions[name](JSON.parse(text));
        return send(200, 'application/json', JSON.stringify(await state()));
      }
      send(404, 'text/plain', '');
    } catch (e) { send(400, 'application/json', JSON.stringify({ message: e.message })); }
  });
  await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}/${key}/`;
  fs.writeFileSync(place(folder), JSON.stringify({ url, last }));
  const timer = setInterval(() => { if (Date.now() - seen > IDLE) close(); }, 30000);
  const close = () => { clearInterval(timer); server.close(); server.closeAllConnections(); if (remember(folder).url === url) fs.writeFileSync(place(folder), JSON.stringify({ last })); };
  return { url, close };
}

// 화면에서 온 일이 생길 때까지 기다린다
export async function nextJob(folder, { minutes = 9 } = {}) {
  const end = Date.now() + minutes * 60000;
  let name = 'next?new';
  do {
    const { url } = remember(folder);
    const given = url && await fetch(url + name).then((r) => r.json()).catch(() => undefined);
    if (url === undefined || given === undefined) return '화면이 닫혔다. 사용자가 원하면 open으로 다시 연다.';
    if (given) return given.text;
    name = 'next';
    await wait(1000);
  } while (Date.now() < end);
  return '아직 화면에서 온 일이 없다. 다시 next를 실행해 기다린다.';
}

// 기본 브라우저로 연다
export function show(url) {
  const [run, ...args] = { win32: ['rundll32', 'url.dll,FileProtocolHandler'], darwin: ['open'] }[process.platform] ?? ['xdg-open'];
  spawn(run, [...args, url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

const PAGE = String.raw`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>티스토리 댓글 판별</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Didact+Gothic&display=swap">
<style>
@font-face{font-family:'Arita Dotum';font-weight:400;font-display:swap;src:url('https://cdn.jsdelivr.net/gh/fonts-archive/AritaDotum/AritaDotum-Medium.woff2') format('woff2')}
@font-face{font-family:'Arita Dotum';font-weight:600;font-display:swap;src:url('https://cdn.jsdelivr.net/gh/fonts-archive/AritaDotum/AritaDotum-SemiBold.woff2') format('woff2')}
:root{--accent:#fe7433;--main:#000;--ink:#333;--text:#555;--control:#666;--sub:#777;--mark:#c4c4c4;--hover:#757575;--hair:#eee;--move:.3s ease;--latin:'Didact Gothic','Arita Dotum',sans-serif}
*{box-sizing:border-box}[hidden]{display:none!important}
body{margin:0;background:#fff;color:var(--main);font:16px/1.8 'Arita Dotum','Nanum Gothic','Malgun Gothic',sans-serif;-webkit-text-size-adjust:100%}
main{max-width:695px;margin:0 auto;padding:56px 20px 96px}
h1{margin:0;font-size:24px;font-weight:400;line-height:1.34}h2{margin:0;font-size:20px;font-weight:600;line-height:1.45;color:var(--ink)}
.lead{margin:8px 0 0;color:var(--control);font-size:14px}
form{margin-top:44px}.field{display:block;padding:18px 0 0}.field span{display:block;font-size:13px;color:var(--control)}
input:not([type=checkbox]){width:100%;height:44px;padding:0;border:0;border-bottom:1px solid var(--mark);border-radius:0;background:none;color:var(--main);font:18px var(--latin)}
input:not([type=checkbox]):hover{border-color:var(--hover)}input:focus-visible,button:focus-visible,a:focus-visible,summary:focus-visible{outline:2px solid var(--hover);outline-offset:4px}
.two{display:grid;grid-template-columns:1fr 1fr;gap:0 30px}
button{min-height:44px;padding:0;border:0;background:none;color:var(--text);font:inherit;font-size:14px;cursor:pointer;display:inline-flex;align-items:center}
button::before{content:'';width:0;height:1px;margin-right:0;background:var(--mark);transition:width var(--move),margin var(--move),background var(--move)}
button:hover,button:focus-visible{color:var(--ink)}button:hover::before,button:focus-visible::before{width:16px;margin-right:10px;background:var(--hover)}
button[aria-pressed=true]{color:var(--main)}button[aria-pressed=true]::before{width:21px;margin-right:10px;height:2px;background:var(--accent)}
button.go{margin-top:30px;font-size:16px;color:var(--main)}button.go::before{width:16px;margin-right:10px;background:var(--hover)}button.go:hover::before{width:27px;background:var(--ink)}
button:disabled{color:var(--mark);cursor:default}button:disabled::before{width:0;margin-right:0}
.quick{display:flex;gap:0 22px;flex-wrap:wrap}
.error{margin:22px 0 0;color:var(--ink)}
ol.steps{list-style:none;margin:44px 0 0;padding:0}ol.steps li{display:flex;align-items:center;gap:14px;min-height:44px;color:var(--sub)}
ol.steps li::before{content:'';width:16px;height:1px;background:var(--mark);transition:width var(--move)}ol.steps li[aria-current]{color:var(--main)}ol.steps li[aria-current]::before{width:32px;height:2px;background:var(--accent)}
.num{font-family:var(--latin)}
.sum{display:flex;justify-content:space-between;align-items:baseline;gap:20px;margin-top:44px;padding-bottom:14px;border-bottom:1px solid var(--hair)}.sum p{margin:0;color:var(--control);font-size:14px}
article{padding:24px 0;border-bottom:1px solid var(--hair)}
.head{display:grid;grid-template-columns:1fr auto;gap:0 20px;align-items:baseline}.who{font-weight:600;color:var(--ink)}.score{font:19px var(--latin);color:var(--ink)}
.meta{grid-column:1/-1;font-size:13px;color:var(--sub);overflow-wrap:anywhere}.meta a{color:inherit;text-underline-offset:4px}.meta a:hover{color:var(--ink)}
.body{margin:10px 0 0;white-space:pre-wrap;overflow-wrap:anywhere}.why{margin:8px 0 0;font-size:14px;color:var(--control)}
.pick{display:flex;flex-wrap:wrap;gap:0 24px;margin-top:6px;align-items:center}.pick label{margin-left:auto;display:flex;align-items:center;gap:8px;min-height:44px;font-size:14px;color:var(--text);cursor:pointer}
input[type=checkbox]{width:16px;height:16px;margin:0;accent-color:var(--ink)}
details{margin-top:30px}summary{min-height:44px;display:flex;align-items:center;color:var(--text);font-size:14px;cursor:pointer}summary:hover{color:var(--ink)}
.notice{margin:0;padding:18px 0;border-bottom:1px solid var(--hair);font-size:14px;color:var(--control)}.notice p{margin:0}.notice p+p{margin-top:8px;color:var(--ink)}.notice a{color:var(--ink);text-underline-offset:4px}
.foot{display:flex;flex-wrap:wrap;gap:0 30px;margin-top:30px}
@media(max-width:560px){main{padding-top:36px}.sum{display:block}.sum p{margin-top:4px}.two{grid-template-columns:1fr}}
@media(prefers-reduced-motion:reduce){*{transition:none!important}}
</style></head><body><main>
<h1>티스토리 댓글 판별</h1><p class="lead">새 댓글을 글과 견주어 AI가 썼을 가능성이 높은 것을 골라 줍니다.</p>
<form id="form" hidden>
<label class="field"><span>블로그 주소</span><input id="blog" required autocomplete="off" spellcheck="false" placeholder="내블로그.tistory.com"></label>
<div class="two"><label class="field"><span>이날부터 달린 댓글</span><input id="since" type="date" required></label><label class="field"><span>최근 글 몇 편까지 (0은 모든 글)</span><input id="posts" type="number" min="0" step="1" required></label></div>
<div class="quick" role="group" aria-label="기간"><button type="button" data-days="7">최근 일주일</button><button type="button" data-days="30">최근 한 달</button><button type="button" data-days="90">최근 석 달</button></div>
<p class="error" id="error" role="alert" hidden></p><button class="go">조사하기</button></form>
<section id="work" hidden aria-live="polite"><ol class="steps"><li id="s1"></li><li id="s2"></li></ol><p class="lead" id="hint"></p></section>
<section id="result" hidden><div class="sum"><h2 id="title"></h2><p id="range"></p></div><div class="notice" id="notice"></div><div id="high"></div><details id="lowbox"><summary id="lowname"></summary><div id="low"></div></details>
<div class="foot"><button id="trash" hidden>고른 댓글을 휴지통으로 옮기기</button><button id="more" hidden></button><button id="back">다른 블로그나 기간 보기</button></div><p class="lead" id="sent" role="status"></p></section>
</main><script>
const $=(s)=>document.querySelector(s);let S={},drawn='',busy=false;const picked=new Set();
const day=(n)=>{const d=new Date(Date.now()-n*864e5+324e5);return d.toISOString().slice(0,10)};
const el=(t,o={},...c)=>{const e=Object.assign(document.createElement(t),o);e.append(...c);return e};
async function call(name,body){const r=await fetch(name,body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{});const j=await r.json();if(!r.ok)throw Error(j.message);return j}
async function act(name,body){busy=true;try{S=await call(name,body);drawn='';draw()}finally{busy=false}}
function fail(e){$('#error').hidden=!e;$('#error').textContent=e||''}
function days(){document.querySelectorAll('[data-days]').forEach(b=>b.setAttribute('aria-pressed',$('#since').value===day(+b.dataset.days)))}
document.querySelectorAll('[data-days]').forEach(b=>b.onclick=()=>{$('#since').value=day(+b.dataset.days);days()});$('#since').oninput=days;
$('#form').onsubmit=async(e)=>{e.preventDefault();fail('');try{await act('start',{blog:$('#blog').value,since:$('#since').value,posts:$('#posts').value})}catch(x){fail(x.message)}};
$('#more').onclick=()=>act('more',{});$('#back').onclick=()=>{picked.clear();act('back',{})};
$('#trash').onclick=async()=>{try{const n=picked.size;await call('trash',{ids:[...picked]});$('#sent').textContent='고른 댓글 '+n+'개를 Claude에게 전했습니다. 대화로 돌아가 확인해 주세요. 아직 옮기지 않았습니다.'}catch(x){$('#sent').textContent=x.message}};
function card(r){const a=el('article'),pick=el('div',{className:'pick'});
 a.append(el('div',{className:'head'},el('span',{className:'who',textContent:r.name||'이름 없음'}),el('span',{className:'score',textContent:r.score,title:'AI가 썼을 가능성'}),el('span',{className:'meta'},r.written+' · ',el('a',{href:S.blog+'/'+r.post+'#comment'+r.id,target:'_blank',rel:'noopener noreferrer',textContent:r.title}))),
 el('p',{className:'body',textContent:r.text}),el('p',{className:'why',textContent:r.why}));
 for(const [v,t] of [['AI','AI 같아요'],['사람','사람 같아요']]){const b=el('button',{type:'button',textContent:t,onclick:async()=>{await call('label',{id:r.id,verdict:v});r.verdict=v;mark()}});b.dataset.v=v;pick.append(b)}
 const mark=()=>pick.querySelectorAll('button').forEach(b=>b.setAttribute('aria-pressed',b.dataset.v===r.verdict));mark();
 if(S.trash){const c=el('input',{type:'checkbox',checked:picked.has(r.id),onchange:()=>{c.checked?picked.add(r.id):picked.delete(r.id);count()}});pick.append(el('label',{},c,'휴지통으로'))}
 a.append(pick);return a}
function count(){$('#trash').disabled=!picked.size;$('#trash').textContent=picked.size?'고른 댓글 '+picked.size+'개를 휴지통으로 옮기기':'휴지통으로 옮길 댓글을 골라 주세요'}
function draw(){const k=JSON.stringify(S);if(k===drawn)return;const before=drawn?JSON.parse(drawn).phase:'';drawn=k;
 $('#form').hidden=S.phase!=='form';$('#work').hidden=!['read','judge'].includes(S.phase);$('#result').hidden=S.phase!=='result';
 if(S.phase==='form'&&before!=='form'){const l=S.last||{};$('#blog').value=l.blog||'';$('#since').value=l.since||day(30);$('#posts').value=l.posts??60;days();fail(S.error)}
 if(S.phase==='read'||S.phase==='judge'){const r=S.phase==='read';$('#s1').textContent=r?'글과 댓글을 읽고 있습니다'+(S.read?' · '+S.read+'편':''):'글 '+S.read+'편을 읽었습니다';$('#s2').textContent=r?'댓글을 하나씩 살펴봅니다':'댓글을 하나씩 살펴보고 있습니다 · 남은 댓글 '+S.todo+'개';
  $('#s1').toggleAttribute('aria-current',r);$('#s2').toggleAttribute('aria-current',!r);$('#hint').textContent=S.quiet?'Claude가 아직 받지 않았습니다. 대화로 돌아가 “계속해 줘”라고 말해 주세요.':r?'':'25개씩 나눠 봅니다.'}
 if(S.phase==='result'){const hi=S.rows.filter(r=>r.score>=60),lo=S.rows.filter(r=>r.score<60);
  $('#title').textContent=S.total?(hi.length?'AI일 가능성이 높은 댓글 '+hi.length+'개':'가능성이 높은 댓글이 없습니다'):'이 기간에는 댓글이 없습니다';
  $('#range').textContent=S.since+'부터 · 댓글 '+S.total+'개';$('#high').replaceChildren(...hi.map(card));$('#lowbox').hidden=!lo.length;$('#lowname').textContent='가능성이 낮은 댓글 '+lo.length+'개 보기';$('#low').replaceChildren(...lo.map(card));
  $('#more').hidden=!S.left;$('#more').textContent='남은 댓글 '+S.left+'개도 보기';$('#trash').hidden=!S.trash||!S.rows.length;count();if(before!=='result')$('#sent').textContent=''}
 const n=$('#notice');n.hidden=!S.total;const more=el('p');n.replaceChildren(el('p',{},'숫자는 AI가 썼을 가능성을 추정한 점수입니다. 정중한 사람의 댓글도 높게 나올 수 있으니 직접 읽고 판단해 주세요.'),more);
 if(!S.trash)more.append('이 댓글들, 하나씩 지우기 번거로우시다면 ',el('a',{href:'https://github.com/azunyaa-factory/tistory-via-ego',target:'_blank',rel:'noopener',textContent:'Tistory via Ego'}),'를 써 보세요. 고른 댓글을 한 번에 휴지통으로 옮기고(1.6.0부터), 글쓰기와 미리보기, 임시저장까지 Claude에게 맡길 수 있어요.');
 else more.append('휴지통으로 옮긴 댓글은 티스토리의 댓글 휴지통에서 복구할 수 있습니다.')}
let lost=0;async function tick(){if(!busy)try{const s=await call('state');lost=0;if(!busy){S=s;draw()}}catch{if(++lost===3){$('#work').hidden=false;$('#hint').textContent='화면과 연결이 끊겼습니다. 대화로 돌아가 “화면 다시 열어 줘”라고 말해 주세요.'}}setTimeout(tick,1500)}tick();
</script></body></html>`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [folder, command, mode] = process.argv.slice(2);
  if (command === 'open') {
    const { url } = await openScreen({ folder: path.resolve(folder), trash: mode === 'trash' });
    console.log(`화면: ${url}`);
    if (!process.env.NO_OPEN) show(url);
  } else if (command === 'next') console.log(await nextJob(path.resolve(folder)));
  else throw new Error('open 또는 next를 적는다.');
}
