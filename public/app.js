const $ = id => document.getElementById(id);
const paths = {
  edit:'M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7 M16 3a2 2 0 0 1 3 3l-8 8-4 1 1-4z',
  list:'M8 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-3 M7 11h4 M7 16h6 M21 6a5 5 0 1 1-10 0 5 5 0 0 1 10 0 M16 3v3l2 1',
  folder:'M3 7V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  chat:'M21 11a8 8 0 0 1-8 8H8l-5 3 1-6a8 8 0 0 1-1-5 9 9 0 0 1 18 0Z',
  refresh:'M20 9a8 8 0 1 0 0 7 M20 3v6h-6', x:'m6 6 12 12 M18 6 6 18',
  globe:'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M2 12h20 M12 2c5 5 5 15 0 20-5-5-5-15 0-20Z',
  chevron:'m7 10 5 5 5-5',calendar:'M4 6h16v15H4z M4 10h16 M8 3v5 M16 3v5',
  clock:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 6v6l4 2',
  mailclock:'M12 18H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v3 M3 6l8 6 8-6 M23 16a5 5 0 1 1-10 0 5 5 0 0 1 10 0 M18 13.5V16l1.6 1',
  info:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 11v5 M12 7.5v.1',menu:'M3 6h18 M3 12h18 M3 18h18'
};
function icon(name) {
  const s = document.createElementNS('http://www.w3.org/2000/svg','svg');
  for (const [k,v] of Object.entries({viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':'1.65','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'})) s.setAttribute(k,v);
  const path = document.createElementNS(s.namespaceURI,'path');
  path.setAttribute('d',paths[name]); s.append(path); return s;
}
document.querySelectorAll('[data-icon]').forEach(el => el.append(icon(el.dataset.icon)));
const el = (tag, text, cls) => {
  const node = document.createElement(tag); node.textContent = text || '';
  if (cls) node.className = cls;
  return node;
};
const local = d => new Date(d.getTime() - d.getTimezoneOffset()*60000).toISOString().slice(0,16);
const when = ms => new Intl.DateTimeFormat('zh-CN',{month:'short',day:'numeric',year:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}).format(ms);
const pending = j => ['pending','sending'].includes(j.status);
const labels = {pending:'待发送',sending:'投递中',queued:'已入队',delivered:'已送达',failed:'发送失败',unconfirmed:'待核对',cancelled:'已取消'};
const providers = {codex:'Codex',workbuddy:'WorkBuddy'};
let provider = 'codex', catalogVersion = 0;
const state = {projects:[],jobs:[],edit:null,requestId:crypto.randomUUID(),tab:'waiting',view:'compose',cancel:null};
async function api(path, method = 'GET', data) {
  const opts = {method,headers:{'X-Later':'1'}};
  if (data) { opts.headers['Content-Type']='application/json'; opts.body=JSON.stringify(data); }
  let response;
  try { response = await fetch('/api/'+path,opts); } catch { throw new Error('无法连接本地服务，请重新启动 Later。'); }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '请求失败。');
  return result;
}
function notice(message = '', error = false) {
  $('notice').hidden = !message; $('notice').textContent = message; $('notice').classList.toggle('error',error);
}
function side(open) {
  document.body.classList.toggle('sideOpen',open); $('shade').hidden=!open;
  if (open) $('closeSide').focus();
}
function view(name) {
  state.view=name; side(false); $('compose').hidden=name!=='compose'; $('plans').hidden=name!=='plans';
  $('composeNav').classList.toggle('active',name==='compose'); $('plansNav').classList.toggle('active',name==='plans');
  $('crumb').textContent=name==='compose'?$('formTitle').textContent:'发送计划';
  notice(); if (name==='plans') renderJobs();
}
function setTime(kind) {
  const d = new Date();
  if (kind==='tomorrow') { d.setDate(d.getDate()+1); d.setHours(9,0,0,0); }
  else d.setMinutes(d.getMinutes()+Number(kind),0,0);
  $('due').value=local(d);
}
function threads(selected = '') {
  const list=state.projects.find(p=>p.id===$('project').value)?.threads || [];
  $('thread').replaceChildren(new Option(list.length?'选择对话':($('project').value?'项目中暂无对话':'请先选择项目'),''));
  for (const t of list) $('thread').add(new Option(t.title,t.id));
  $('thread').value=list.some(t=>t.id===selected)?selected:'';
  $('thread').disabled=!list.length;
  for (const b of $('projectList').querySelectorAll('button')) b.classList.toggle('chosen',b.dataset.id===$('project').value);
}
async function loadProjects(next = provider, project = $('project').value, thread = $('thread').value) {
  const version=++catalogVersion;
  provider=next;
  for (const b of document.querySelectorAll('[data-provider]')) b.setAttribute('aria-pressed',String(b.dataset.provider===next));
  state.projects=[]; $('project').replaceChildren(new Option('正在读取项目…','')); $('projectList').replaceChildren(); threads();
  let items;
  try { items=await api('projects?provider='+next); }
  catch (err) {
    if (version!==catalogVersion) return;
    $('project').replaceChildren(new Option('项目列表不可用',''));
    throw err;
  }
  if (version!==catalogVersion) return;
  state.projects=items; $('project').replaceChildren(new Option('选择项目','')); $('projectList').replaceChildren();
  for (const p of items) {
    $('project').add(new Option(p.name,p.id));
    const b=el('button','','proj'); b.dataset.id=p.id; b.title=p.name;
    b.append(icon('folder'),el('span',p.name));
    b.onclick=()=>{view('compose'); $('project').value=p.id; threads(); $('thread').focus();};
    $('projectList').append(b);
  }
  if (!items.length) $('projectList').append(el('p','暂无本地项目','sideEmpty'));
  $('project').value=items.some(p=>p.id===project)?project:'';
  threads(thread);
}
function editMode(job) {
  for (const im of draftImages) if (im.file) URL.revokeObjectURL(im.url);
  draftImages=(job?.images || []).map(im=>({...im,url:imageUrl(job,im)}));
  renderDraftImages();
  state.edit=job?.id || null; state.requestId=crypto.randomUUID();
  $('formTitle').textContent=job?'编辑定时消息':'新建定时消息';
  $('submit').querySelector('span').textContent=job?'保存修改':'安排发送';
  $('discard').hidden=!job;
  if (job) {
    loadProjects(job.provider || 'codex',job.projectId,job.threadId).catch(err=>notice(err.message,true));
    $('prompt').value=job.prompt; $('due').value=local(new Date(job.due));
  }
  else { $('prompt').value=''; setTime(30); }
  charCount(); view('compose');
}
function charCount(){ $('charCount').textContent=$('prompt').value.length+' / 8000'; }
let draftImages=[];
const imageUrl=(job,im)=>'/api/jobs/'+job.id+'/images/'+im.id;
function thumbnail(im, url) {
  const link=el('a'); link.href=url; link.target='_blank'; link.rel='noopener';
  const img=el('img'); img.src=url; img.alt=im.name; img.loading='lazy';
  link.append(img);return link;
}
function renderDraftImages() {
  $('draftImages').hidden=!draftImages.length;
  $('draftImages').replaceChildren(...draftImages.map(im=>{
    const tile=el('div','','imageTile');
    const remove=el('button','×'); remove.type='button';remove.setAttribute('aria-label','移除 '+im.name);
    remove.onclick=()=>{
      draftImages=draftImages.filter(item=>item!==im);
      if(im.file) URL.revokeObjectURL(im.url);
      renderDraftImages(); $('attach').focus();
    };
    tile.append(thumbnail(im,im.url),remove);return tile;
  }));
}
function addImages(files) {
  if (!files.length) return;
  if (files.some(f=>!['image/png','image/jpeg','image/webp'].includes(f.type)))
    return notice('请选择 PNG、JPEG 或 WebP 图片。',true);
  if (draftImages.length+files.length>4 || files.some(f=>!f.size || f.size>4*1024*1024) ||
      [...draftImages,...files].reduce((sum,f)=>sum+f.size,0)>8*1024*1024)
    return notice('每条计划最多 4 张图片，每张最大 4 MiB，总计最大 8 MiB。',true);
  for(const file of files) draftImages.push({file,name:file.name,size:file.size,url:URL.createObjectURL(file)});
  renderDraftImages();notice();
}
function uploadImage(im) {
  if (!im.file) return {id:im.id,name:im.name};
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve({name:im.name,data:reader.result.split(',')[1]});
    reader.onerror=()=>reject(new Error('读取图片失败，请重新选择。'));
    reader.readAsDataURL(im.file);
  });
}
$('attach').onclick=()=>$('imageFiles').click();
$('imageFiles').onchange=e=>{addImages([...e.target.files]);e.target.value='';};
$('editor').onpaste=e=>{
  const files=[...e.clipboardData.files];if(files.length){e.preventDefault();addImages(files);}
};
$('editor').ondragover=e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault();};
$('editor').ondrop=e=>{if(e.dataTransfer.files.length){e.preventDefault();addImages([...e.dataTransfer.files]);}};
function renderJobs() {
  const jobs=state.jobs.filter(j=>pending(j)===(state.tab==='waiting'));
  if (state.tab==='history') jobs.reverse();
  $('count').textContent=state.jobs.filter(pending).length;
  document.querySelectorAll('[data-tab]').forEach(b=>b.classList.toggle('selected',b.dataset.tab===state.tab));
  const nodes=jobs.map(j=>{
    const box=el('article','','job'), top=el('div','','jobTop');
    top.append(el('strong',when(j.due)),el('span',labels[j.status]||j.status,'badge')); box.append(top);
    box.append(el('p',j.prompt),el('small',providers[j.provider || 'codex']+'  /  '+j.project+'  /  '+j.thread));
    if (j.images?.length) {
      const strip=el('div','','imageStrip');strip.append(...j.images.map(im=>thumbnail(im,imageUrl(j,im))));box.append(strip);
    }
    if (j.detail) box.append(el('small',j.detail));
    if (j.status==='pending') {
      const buttons=el('div','','jobActions'),edit=el('button','编辑'),cancel=el('button','取消');
      edit.onclick=()=>editMode(j);cancel.onclick=()=>{state.cancel=j.id; $('cancelDialog').showModal();};
      buttons.append(edit,cancel);box.append(buttons);
    }
    return box;
  });
  if (!nodes.length) {
    const box=el('div','','empty'), sign=el('i'); sign.append(icon('mailclock'));
    box.append(sign,el('h2',state.tab==='waiting'?'没有待发送的消息':'暂无历史记录'),el('p',state.tab==='waiting'?'安排好的消息会出现在这里。':'已投递或取消的计划会出现在这里。'));nodes.push(box);
  }
  $('jobList').replaceChildren(...nodes);
}
let pollVersion=0;
async function loadJobs() {
  const version=++pollVersion;
  try {
    const jobs=await api('jobs'); if(version!==pollVersion)return;
    $('health').textContent='服务运行中'; document.body.classList.add('online');
    if(JSON.stringify(jobs)!==JSON.stringify(state.jobs)) {state.jobs=jobs;renderJobs();}
  } catch(err) {
    if(version!==pollVersion)return;
    $('health').textContent='服务已断开'; document.body.classList.remove('online'); throw err;
  }
}
$('form').onsubmit=async e=>{
  e.preventDefault(); const due=new Date($('due').value).getTime(),prompt=$('prompt').value;
  if (!$('thread').value || (!prompt.trim() && !draftImages.length) || !(due>Date.now())) return notice('请选择项目、对话和未来的时间，并添加文字或图片。',true);
  $('submit').disabled=true;
  try {
    const editing=Boolean(state.edit);
    const payload={id:state.edit||state.requestId,provider,projectId:$('project').value,threadId:$('thread').value,prompt,due};
    $('form').inert=true;
    payload.images=await Promise.all(draftImages.map(uploadImage));
    await api('jobs',editing?'PUT':'POST',payload);
    editMode(null);state.tab='waiting';view('plans');await loadJobs();notice(editing?'已保存修改。':'已安排发送 · '+when(due));
  } catch(err){notice(err.message,true);} finally{$('form').inert=false;$('submit').disabled=false;}
};
$('confirmCancel').onclick=async()=>{
  $('cancelDialog').close();
  try {await api('jobs/'+state.cancel,'DELETE');await loadJobs();notice('已取消这条发送计划。');}catch(err){notice(err.message,true);}
};
$('keep').onclick=()=>$('cancelDialog').close();
$('stopService').onclick=async()=>{
  try {
    const jobs=await api('jobs');
    const count=jobs.filter(job=>job.status==='pending').length;
    $('pendingCount').textContent='当前有 '+count+' 条待发送计划。';
    $('stopError').textContent='';
    $('stopDialog').showModal();
  } catch(err) { notice(err.message,true); }
};
$('keepService').onclick=()=>$('stopDialog').close();
$('confirmStop').onclick=async()=>{
  $('confirmStop').disabled=true;
  try {
    await api('shutdown','POST');
    clearInterval(pollTimer);
    $('stopDialog').close();
    side(false);
    $('sidebar').hidden=true;
    document.querySelector('main').hidden=true;
    $('stoppedScreen').hidden=false;
    $('stoppedScreen').querySelector('h1').focus();
    ++pollVersion;
  } catch(err) {
    $('stopError').textContent=err.message;
    $('confirmStop').disabled=false;
  }
};
$('discard').onclick=()=>editMode(null);
$('composeNav').onclick=()=>state.edit?editMode(null):view('compose');
$('plansNav').onclick=()=>{view('plans');loadJobs().catch(err=>notice(err.message,true));};
$('project').onchange=()=>threads();$('prompt').oninput=charCount;
for (const b of document.querySelectorAll('[data-provider]')) b.onclick=()=>{
  if (b.dataset.provider===provider) return;
  notice(); loadProjects(b.dataset.provider,'','').catch(err=>notice(err.message,true));
};
$('openSide').onclick=()=>side(true);$('closeSide').onclick=$('shade').onclick=()=>{side(false);$('openSide').focus();};
document.onkeydown=e=>{if (e.key==='Escape' && document.body.classList.contains('sideOpen')) $('closeSide').click();};
$('refresh').onclick=async()=>{try{await loadProjects();notice('项目列表已刷新。');}catch(err){notice(err.message,true);}};
for(const b of document.querySelectorAll('[data-delay]')) b.onclick=()=>setTime(b.dataset.delay);
for(const b of document.querySelectorAll('[data-tab]')) b.onclick=()=>{state.tab=b.dataset.tab;renderJobs();};
$('zone').textContent=Intl.DateTimeFormat().resolvedOptions().timeZone;
setTime(30); renderJobs();threads();
const pollTimer=setInterval(()=>loadJobs().catch(()=>{}),4000);
await Promise.all([loadProjects(),loadJobs()].map(p=>p.catch(err=>notice(err.message,true))));
