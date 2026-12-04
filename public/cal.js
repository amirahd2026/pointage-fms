// Agenda de la semaine partagé par les espaces étudiant et enseignant
window.FMSCal=(()=>{
const JOURS=['Lundi','Mardi','Mercredi','Jeudi','Vendredi','Samedi','Dimanche'];
const PAL=['#2e7d32','#1565c0','#6a1b9a','#c62828','#ef6c00','#00838f','#ad1457','#558b2f','#4527a0','#795548','#b8860b','#37474f'];
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const mondayOf=d=>{const t=new Date(d+'T12:00:00Z');t.setUTCDate(t.getUTCDate()-((t.getUTCDay()+6)%7));return t.toISOString().slice(0,10);};
const addDays=(d,n)=>{const t=new Date(d+'T12:00:00Z');t.setUTCDate(t.getUTCDate()+n);return t.toISOString().slice(0,10);};
const fmtD=d=>new Date(d+'T12:00:00').toLocaleDateString('fr-FR',{day:'2-digit',month:'2-digit'});
const fmtLong=d=>new Date(d+'T12:00:00').toLocaleDateString('fr-FR',{weekday:'long',day:'numeric',month:'long'});
const toMin=t=>{const[a,b]=String(t).split(':').map(Number);return a*60+(b||0);};
const today=()=>{const n=new Date();return `${n.getFullYear()}-${String(n.getMonth()+1).padStart(2,'0')}-${String(n.getDate()).padStart(2,'0')}`;};
const normTxt=x=>String(x||'').normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase().replace(/\s+/g,' ').trim();
const matName=c=>String(c).split(/\s+[–-]\s+/)[0];
const matKey=c=>normTxt(matName(c));
let colors={};
const room=c=>c.mode==='distance'?'À distance'+(c.salle?' · '+c.salle:''):c.salle||'à préciser';
function colorOf(c){const k=matKey(c);if(colors[k])return colors[k];let h=0;for(const ch of k)h=(h*31+ch.charCodeAt(0))>>>0;return PAL[h%PAL.length];}
const lines=(c,o)=>(o.promo&&!c.kind?`<span class="ln"><i>Promo</i>${esc(c.promotion)}</span>`:'')+(o.prof!==false||c.kind?`<span class="ln"><i>${c.kind==='stage'?'Tuteur':c.kind==='rdv'&&o.prof===false?'Avec':'Prof'}</i>${esc(c.enseignant||'à préciser')}</span>`:'')+`<span class="ln"><i>${c.kind==='stage'?'Lieu':'Salle'}</i>${esc(room(c))}</span>`;
function agenda(list,monday,o={}){
  const nd=list.some(c=>new Date(c.date+'T12:00:00').getDay()===6)?6:5;
  let s=8*60,e=18*60;list.forEach(c=>{s=Math.min(s,toMin(c.debut));e=Math.max(e,toMin(c.fin));});
  s=Math.floor(s/60)*60;e=Math.ceil(e/60)*60;const PX=1.45,H=(e-s)*PX;
  let h=`<div class="cal" style="grid-template-columns:52px repeat(${nd},minmax(0,1fr))"><div class="h"></div>`;
  for(let d=0;d<nd;d++){const ds=addDays(monday,d);h+=`<div class="h ${ds===today()?'today':''}">${JOURS[d]} ${fmtD(ds)}</div>`;}
  h+=`<div class="tm" style="height:${H}px">`;for(let m=s;m<=e;m+=60)h+=`<span style="top:${(m-s)*PX}px">${String(m/60).padStart(2,'0')}:00</span>`;h+='</div>';
  for(let d=0;d<nd;d++){
    const ds=addDays(monday,d),items=list.filter(c=>c.date===ds).sort((a,b)=>a.debut.localeCompare(b.debut));
    const lane=new Map(),cnt=new Map();let grp=[],lanes=[],gEnd=-1;
    const flush=()=>{grp.forEach(x=>cnt.set(x,lanes.length));grp=[];lanes=[];};
    items.forEach(c=>{if(toMin(c.debut)>=gEnd)flush();let i=lanes.findIndex(x=>x<=toMin(c.debut));if(i<0){i=lanes.length;lanes.push(0);}lanes[i]=toMin(c.fin);lane.set(c,i);grp.push(c);gEnd=Math.max(gEnd,toMin(c.fin));});flush();
    h+=`<div class="col" style="height:${H}px">`;for(let m=s;m<=e;m+=60)h+=`<div class="hr" style="top:${(m-s)*PX}px"></div>`;
    for(const c of items){const l=lane.get(c),n=cnt.get(c)||1,col=colorOf(c.cours);
      h+=`<div class="ev ${c.cancelled?'cx':''} ${n>1?'nr':''}" title="${esc(c.cours)}" style="background:${col}1c;border-left-color:${col};top:${(toMin(c.debut)-s)*PX+1}px;height:${Math.max(22,(toMin(c.fin)-toMin(c.debut))*PX-3)}px;left:calc(${l*100/n}% + 3px);width:calc(${100/n}% - 6px)"><span class="meta">${c.debut}–${c.fin}${c.groupe?' · '+esc(c.groupe):''}</span>${c.cancelled?'<span class="tag">ANNULÉ</span>':''}<b class="cn" style="color:${col}">${esc(c.cours)}</b>${lines(c,o)}</div>`;}
    h+='</div>';}
  return h+'</div>'+legend(list);
}
function legend(list){const seen=new Map();list.forEach(c=>{const k=matKey(c.cours);if(!seen.has(k))seen.set(k,matName(c.cours));});
  return `<div class="legend">${[...seen.values()].map(n=>`<span><span class="sw" style="background:${colorOf(n)}"></span>${esc(n)}</span>`).join('')}</div>`;}
function dayList(list,o={}){
  let h='',cur='';
  for(const c of list){if(c.date!==cur){cur=c.date;const d=new Date(c.date+'T12:00:00');h+=`<div class="day">${JOURS[(d.getDay()+6)%7]} ${fmtD(c.date)}</div>`;}
    h+=`<div class="item ${c.cancelled?'cx':''}" style="border-left-color:${colorOf(c.cours)}"><span class="muted">${c.debut}–${c.fin}${c.groupe?' · '+esc(c.groupe):''}</span>${c.cancelled?'<span class="tag">ANNULÉ</span>':''}<br><b style="color:${colorOf(c.cours)};font-size:16px">${esc(c.cours)}</b>${o.promo&&!c.kind?`<br><span><b class="k">Promo</b> ${esc(c.promotion)}</span>`:''}${o.prof!==false||c.kind?`<br><span><b class="k">${c.kind==='stage'?'Tuteur':c.kind==='rdv'&&o.prof===false?'Avec':'Prof'}</b> ${esc(c.enseignant||'à préciser')}</span>`:''}<br><span><b class="k">${c.kind==='stage'?'Lieu':'Salle'}</b> ${esc(room(c))}</span></div>`;}
  return h;
}
const CSS=`.cal{display:grid;min-width:860px}
.cal .h{font-weight:700;color:var(--main);font-size:13px;padding:6px 8px 10px;border-bottom:2px solid var(--line)}
.cal .h.today{color:var(--bright)}
.cal .col{position:relative;border-left:1px solid var(--line)}
.cal .hr{position:absolute;left:0;right:0;border-top:1px dashed #e3eae5}
.cal .tm{position:relative;font-size:11px;color:var(--muted)}
.cal .tm span{position:absolute;right:8px;transform:translateY(-50%)}
.ev{position:absolute;border-radius:10px;padding:5px 8px;font-size:12px;line-height:1.3;overflow:hidden;background:#e6f4ea;border-left:4px solid var(--bright);color:var(--ink)}
.ev .meta{color:var(--muted);font-size:11px}
.ev .ln{display:block;font-size:12.5px;font-weight:600;color:#1f2d28;line-height:1.35;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ev .ln i{font-style:normal;display:inline-block;min-width:38px;font-size:9.5px;font-weight:700;letter-spacing:.8px;text-transform:uppercase;background:rgba(255,255,255,.85);border-radius:5px;padding:1px 5px;margin-right:6px;color:#5d7a71;text-align:center}
.ev.nr .ln,.ev.nr b.cn{white-space:normal;overflow-wrap:anywhere}.ev.nr .ln i{display:block;width:max-content;margin-bottom:1px}
.ev b.cn{display:block;font-size:14px;line-height:1.25;margin:3px 0 5px;font-weight:700}
.legend{display:flex;flex-wrap:wrap;gap:8px 16px;margin-top:16px;padding-top:14px;border-top:1px solid var(--line);font-size:13px}
.legend span.sw{width:14px;height:14px;border-radius:4px;display:inline-block;margin-right:6px;vertical-align:-2px}
.ev.cx{background:#f1f1f1!important;border-left-color:#b3b3b3!important}.ev.cx b{text-decoration:line-through;color:#777!important}
.tag{display:inline-block;font-size:10px;font-weight:700;letter-spacing:.8px;padding:1px 6px;border-radius:6px;background:#e6e6e6;color:#666;margin-left:4px}
.day{margin:18px 0 8px;font-weight:700;color:var(--main)}
.item{border-left:4px solid var(--bright);background:#f6faf7;border-radius:10px;padding:10px 12px;margin-bottom:8px}
.item.cx{border-left-color:#b3b3b3;background:#f1f1f1}.item.cx b{text-decoration:line-through}
.item .k{display:inline-block;min-width:50px;font-size:10px;letter-spacing:.8px;text-transform:uppercase;color:#5d7a71}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px}
.tile{background:var(--cream);border-radius:14px;padding:14px 16px}
.tile b{display:block;font-size:28px;line-height:1.1;color:var(--main)}
.tile span{font-size:13px;color:var(--muted)}
.bar{height:10px;border-radius:6px;background:#e9eee9;overflow:hidden;min-width:80px}.bar>i{display:block;height:100%;background:var(--bright)}
.st-p{color:#1f7a3a;font-weight:700}.st-a{color:var(--red);font-weight:700}
.weeknav{display:flex;gap:10px;flex-wrap:wrap;align-items:center}`;
const st=document.createElement('style');st.textContent=CSS;document.head.appendChild(st);
return {esc,mondayOf,addDays,fmtD,fmtLong,toMin,today,matName,matKey,colorOf,setColors:c=>{colors=c||{};},agenda,dayList};
})();
