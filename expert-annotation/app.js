'use strict';

const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
})[c]);
const rosterKey = 'expert-pages.expert.' + new URL('.',document.currentScript.src).pathname.replace(/review30\/$/,'');
const modelNames = {A:'Astra', F:'Fable', B:'Qwen4', D:'DeepSeek'};
const arms = ['A','F','B','D'];
const unjudgeable = 'unjudgeable';
const passScore = 6;

const stages = {draft: '未开始', scoring: '标注中', done: '已完成'};
const referenceData = JSON.parse($('annotation-references')?.textContent || '{}');
const rubricFields = ['desc', 'min', 'pass'];
let stopStatistics;
let tasksRequest;
let tasksFailed = false;
const defaultMediaMode = '3d';
const readOnly = !!ExpertPages.readOnly;
const model = {
  tasks: null, byId: {}, expert: readOnly ? '' : sessionStorage.getItem(rosterKey) || '', kind: '', taskFilter: '',
  state: {}, previews: {}, mediaMode: defaultMediaMode, table: [], selected: 'A', allMedia: true, image: 0, category: '',
  search: '', filter: 'all', rubricLanguage: 'zh', pending: 0, loaded: false, route: '', queue: Promise.resolve()
};

const api = ExpertPages.api;

function loadTasks() {
  if (tasksRequest) return tasksRequest;
  tasksFailed = false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  tasksRequest = api('api/tasks', undefined, controller.signal).then(({items}) => {
    model.tasks = items;
    model.byId = Object.fromEntries(model.tasks.map(task => [task.task, task]));
  }).catch(() => {
    tasksFailed = true;
    tasksRequest = undefined;
  }).finally(() => {
    clearTimeout(timeout);
    render();
  });
  return tasksRequest;
}

function message(text, error = false) {
  const tag = $('toast');
  tag.className = error ? 'show bad' : 'show';
  tag.textContent = text;
  clearTimeout(message.timer);
  message.timer = setTimeout(() => { tag.className = ''; }, 3000);
}

function status(text) {
  $('who-btn').hidden=readOnly;
  $('nav-stats').hidden=!model.expert || !model.loaded;
  $('sync').textContent = ExpertPages.statusLabel(model.expert) || (text ?? (model.expert ? '已连接' : '只读'));
  $('who-btn').textContent = model.expert ? model.expert + ' · 换人' : '填写姓名评审';
}

function askName() {
  if (readOnly) return;
  if (model.pending) return message('请等标注保存完成', true);
  $('who-name').value = model.expert;
  $('who-title').textContent = model.expert ? '换一个名字' : '填写评审姓名';
  $('who-cancel').textContent = model.expert ? '不换了' : '先只看看';
  $('who-clear').hidden = !model.expert;
  $('who').showModal();
  $('who-name').select();
}

async function setExpert(expert) {
  if (readOnly) return;
  model.expert = expert;
  model.state = {};
  model.loaded = !expert;
  model.failed = false;
  if (expert) sessionStorage.setItem(rosterKey, expert);
  else sessionStorage.removeItem(rosterKey);
  if ($('who').open) $('who').close();
  if (!expert) return render();
  render();
  status('读取标注中…');
  try {
    const result = await api('api/state?expert=' + encodeURIComponent(expert));
    if (model.expert !== expert) return;
    model.state = result.state;
    model.loaded = true;
    render();
  } catch (error) {
    if (model.expert === expert) {
      render();
      status('读取失败');
      message('无法读取标注，请刷新重试', true);
    }
  }
}

function patchLocal(state, task, section, key, value) {
  const map = state[section] ||= {};
  if (key === null) map[task] = value;
  else (map[task] ||= {})[key] = value;
}

function change(task, section, key, value, refresh = true) {
  if (!model.expert || !model.loaded) return askName();
  const body = {batch:'procurement-v2.6-qwen-detail',expert:model.expert,task,section,key,value};
  try { ExpertPages.save(body); }
  catch { renderSheet(model.byId[task]); message('当前浏览器无法保存标注，请检查浏览器存储空间。',true); return; }
  patchLocal(model.state,task,section,key,value);
  if (refresh) renderSheet(model.byId[task]);
  status('正在同步…');
  ExpertPages.flush();
}
let refreshingExpert = false;
addEventListener('expert-pages-sync', () => { if(model.expert) status('已保存'); });
addEventListener('expert-pages-reconnect', async () => {
  if (!model.expert || refreshingExpert) return;
  refreshingExpert=true;
  const expert=model.expert;
  try {
    const result=await api('api/state?expert='+encodeURIComponent(expert));
    if (model.expert===expert) { model.state=result.state; model.loaded=true; render(); }
  } catch { status('同步服务未连接'); } finally { refreshingExpert=false; }
});
function entries(task) {
  const edits = model.state._rubrics?.[task.task] || {};
  const base = [...task.rule.map(item => ({...item, group:'rule'})), ...task.vlm.map(item => ({...item, group:'vlm'}))];
  const original = new Set(base.map(item => item.id));
  const existing = base.map(item => ({...item, ...edits[item.id]}));
  const added = Object.entries(edits).filter(([id]) => !original.has(id))
    .map(([id,value]) => ({id, w:0, ...value, added:true}));
  return existing;
}

function taskUrl(task) {
  return '#/t/' + encodeURIComponent(task.task);
}
function astraScore(task) {
  const score=judgeScore(task,'A');
  return Number.isFinite(score)?'<strong>'+score.toFixed(2)+'</strong>':
    '待评';
}
function taskProgress(task) {
  const taskArms = scoredArms(task);
  const list = entries(task).filter(entry => !entry.removed);
  const scores = model.state._ratings?.[task.task] || {};
  let completed = 0;
  let unable = 0;
  for (const entry of list) for (const arm of taskArms) {
    const value = currentRating(task.task, arm + ':' + entry.id);
    if (isUnjudgeable(value)) unable++;
    if (value != null) completed++;
  }
  const total = list.length * taskArms.length;
  const stage = total && completed===total ? 'done' : (completed || model.state._final?.[task.task]) ? 'scoring' : 'draft';
  return {n: list.length, total, completed, unable, stage};
}

function currentRating(task, key) {
  return model.state._anchors?.[task]?.[key];
}

function isUnjudgeable(value) { return value?.status === unjudgeable; }

function classify(arm) { return modelNames[arm]; }

function render() {
  const path = ExpertPages.routeHash().slice(1) || '/';
  const task = path.startsWith('/t/') ? model.byId[path.split('/')[2]] : null;
  const isStats = path === '/stats' && !!model.expert && model.loaded;
  if (!isStats && stopStatistics) {
    stopStatistics();
    stopStatistics = undefined;
  }
  $('nav-tasks').classList.toggle('on', !isStats);
  $('nav-stats').classList.toggle('on', isStats);
  $('crumb').textContent = task?.title || task?.task || '';
  if ((isStats || model.tasks) && model.route !== path) {
    if (task && model.byId[model.route.split('/')[2]] !== task) {
      model.allMedia = true;
      model.mediaMode = defaultMediaMode;
    }
    model.route = path;
    model.image = 0; model.evidenceView = 'delivery';
    model.filter = 'all';
    window.scrollTo(0,0);
  }
  status(model.pending ? '正在保存…' : model.failed ? '部分保存失败' : undefined);

  if (isStats) {
    if (!stopStatistics) renderStats();
    $('export-csv').hidden = !model.expert;
  } else if (!model.tasks) {
    const main = $('main');
    main.className = 'page';
    if (tasksFailed) {
      main.innerHTML = '暂时无法加载题目。 <button type="button" id="retry-tasks" class="btn">重试</button>';
      $('retry-tasks').onclick = () => {
        loadTasks();
        render();
      };
    } else {
      main.textContent = '正在加载题目…';
      loadTasks();
    }
  } else if (task && path.endsWith('/diff')) {
    renderDiff(task);
  } else if (task) {
    $('main').className = 'review-page';
    $('main').innerHTML = '<section id="sheet" aria-label="记分表"></section>';
    renderSheet(task);
    if (path.endsWith('/rubrics')) requestAnimationFrame(() => $('criteria-heading')?.scrollIntoView({block:'start'}));
  } else {
    renderHome();
  }
}

function homeRows(tasks, personalized) {
  const query = model.search.trim().toLowerCase();
  const rows = tasks.filter(({task, progress}) =>
    (!model.category || model.category === task.cat) &&
    (!model.kind || model.kind === task.kind) &&
    (!personalized || model.taskFilter !== 'todo' || progress.stage !== 'done') &&
    (!personalized || model.taskFilter !== 'done' || progress.stage === 'done') &&
    (!query || `${task.title || ''} ${task.task}`.toLowerCase().includes(query))
  );
  return rows.map(({task, progress}) => {
    const thumb = mainImage(task);
    return `<tr class="link" data-task="${esc(task.task)}"><td><div class="tcell">${thumb ? `<img class="thumb" data-media="${esc(thumb.data)}" alt="" loading="lazy">` : ''}
      <div><a class="mimo-link" href="${esc(taskUrl(task))}">${esc(task.title || task.task)}</a><div class="tid">${esc(task.task)} · ${task.kind === 'dynamic' ? '动态' : '静态'}</div></div></div></td>
      <td>${esc(task.cat)}</td><td class="batch-score">${astraScore(task)}</td>
      ${personalized ? `<td><span class="pill ${progress.stage === 'done' ? 'final' : 'draft'}">${stages[progress.stage]}</span></td>` : ''}
      <td>${progress.n} 条</td><td class="mimo-progress">${personalized ? `<span>${progress.completed} / ${progress.total}</span><progress max="${Math.max(1, progress.total)}" value="${progress.completed}"></progress>` : `${progress.total} 格`}</td></tr>`;
  }).join('') || '<tr><td colspan="5" class="mimo-empty">没有匹配的题目</td></tr>';
}

function renderHome() {
  const main = $('main');
  main.className = 'page';
  const personalized = !!(model.expert && model.loaded);
  const tasks = model.tasks.map(task => ({task, progress:taskProgress(task)}));
  const done = tasks.filter(({progress}) => progress.stage === 'done').length;
  const completed = tasks.reduce((sum, {progress}) => sum + progress.completed, 0);
  const total = tasks.reduce((sum, {progress}) => sum + progress.total, 0);
  const todo = tasks.filter(({progress}) => progress.stage !== 'done');
  const next = todo.find(({task, progress}) => progress.completed || progress.stage === 'scoring' ||
    Object.keys(model.state._rubrics?.[task.task] || {}).length)?.task || todo[0]?.task;
  const categories = ['静态资产','人物','动物'];
  const scored=tasks.filter(({task})=>Number.isFinite(judgeScore(task,'A'))).length;
  main.innerHTML = `<div class="page-head"><div><h1>全部题目 · ${model.tasks.length} 道 · v4.3</h1>
    <p class="lede">选择题目查看交付要求、评分对照图和逐项评分细则。</p></div></div>
    <div class="totals"><div class="total"><div class="who">${personalized ? '我的标注进度' : 'Astra 评分进度'}</div>
      <div class="num"><b>${personalized ? `${completed}/${total} 格` : `${scored} / ${model.tasks.length} 道已公布`}</b>
        ${personalized && next ? `<a class="btn primary mimo-resume" href="${esc(taskUrl(next))}">继续标注</a>` : ''}</div>
      ${personalized ? `<div class="bar"><i style="width:${total ? 100 * completed / total : 0}%"></i></div>` : ''}
      <div class="muted">${personalized ? `已完成 ${done} / ${model.tasks.length} 道题 · ` : ''}一格 = 一条评分条目 × 一个模型</div></div></div>
    <div class="mimo-tools"><select id="category" aria-label="分类"><option value="">全部分类</option>${categories.map(c =>
      `<option value="${esc(c)}" ${c === model.category ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>
    <select id="task-kind" aria-label="素材类型">${[['','全部类型'], ['static','静态题'], ['dynamic','动态题']].map(([id,label]) =>
      `<option value="${id}" ${id === model.kind ? 'selected' : ''}>${label}</option>`).join('')}</select>
    ${personalized ? `<select id="task-filter" aria-label="我的完成状态">${[['','全部进度'], ['todo','待完成'], ['done','已完成']].map(([id,label]) =>
      `<option value="${id}" ${id === model.taskFilter ? 'selected' : ''}>${label}</option>`).join('')}</select>` : ''}
    <input id="search" type="search" placeholder="搜索题目" aria-label="搜索题目" value="${esc(model.search)}"></div>
    <div class="mimo-table"><table class="t"><thead><tr><th>题目</th><th>分类</th><th>Astra 评分</th>${personalized?'<th>进行到</th>':''}<th>条目</th><th>${personalized ? '我的标注进度' : '标注格数'}</th></tr></thead><tbody id="task-list">${homeRows(tasks, personalized)}</tbody></table></div>`;
  for (const [id, key] of [['category','category'], ['task-kind','kind'], ['task-filter','taskFilter'], ['search','search']]) {
    $(id)?.addEventListener('input', event => {
      model[key] = event.target.value;
      $('task-list').innerHTML = homeRows(tasks, personalized);
    });
  }
  $('task-list').onclick = event => {
    const row = event.target.closest('[data-task]');
    if (row && !event.target.closest('a')) location.href = taskUrl(model.byId[row.dataset.task]);
  };
}

function mainImage(task) {
  return task.imgs.find(image => image.name === 'preview') || task.imgs[0];
}

function briefLink(task, type, file, label) {
  const text = esc(label);
  if (type === 'attachments') {
    const i = task.att.findIndex(a => a.name === file);
    return i < 0 ? text : '<button class="linkish" type="button" data-attachment="'+i+'">'+text+'</button>';
  }
  const url = task.prompt_references?.[file];
  if (!url) return text;
  return '<a href="'+esc(mediaLink(url))+'" target="_blank" rel="noopener">'+text+'</a>';
}
function inlineBrief(task, line) {
  const inline=/!?\[([^\]\n]+)\]\((?:(?:inputs|\.\.)\/)?(attachments|references)\/([^()\s]+)\)|`([^`]+)`|\*\*([^*]+)\*\*/g;
  let output='', start=0;
  for (const m of line.matchAll(inline)) {
    output+=esc(line.slice(start,m.index)); start=m.index+m[0].length;
    if (m[1]) output+=briefLink(task,m[2],m[3],m[1]);
    else if (m[4]) {
      const file=m[4].match(/^(?:(?:inputs|\.\.)\/)?(attachments|references)\/(.+)$/);
      output+=file ? briefLink(task,file[1],file[2],file[2]) : '<code>'+esc(m[4])+'</code>';
    } else output+='<strong>'+esc(m[5])+'</strong>';
  }
  return output+esc(line.slice(start));
}
function briefMarkdown(task,text) {
  const blocks=[], lines=(text || '').trim().split(/\r?\n/);
  for (let i=0;i<lines.length;) {
    const line=lines[i++].trim();
    if (!line) continue;
    if (line.startsWith('|') && lines[i]?.trim().match(/^\|?\s*:?-{2}/)) {
      const cells=s=>s.trim().replace(/^\||\|$/g,'').split('|').map(x=>inlineBrief(task,x.trim()));
      const head=cells(line); i++;
      let rows='';
      while (i<lines.length && lines[i].trim().startsWith('|')) rows+='<tr>'+cells(lines[i++]).map(x=>'<td>'+x+'</td>').join('')+'</tr>';
      blocks.push('<div class="brief-table"><table><thead><tr>'+head.map(x=>'<th>'+x+'</th>').join('')+'</tr></thead><tbody>'+rows+'</tbody></table></div>');
    } else if (/^#{1,6}\s/.test(line)) blocks.push('<h4>'+inlineBrief(task,line.replace(/^#+\s+/,''))+'</h4>');
    else if (/^[-*]\s|^\d+[.)]\s/.test(line)) {
      const pat=/^[-*]\s/.test(line)?/^[-*]\s+/:/^\d+[.)]\s+/;
      const tag=pat.test('- ')?'ul':'ol', items=[line];
      while(i<lines.length && pat.test(lines[i].trim()))items.push(lines[i++].trim());
      blocks.push('<'+tag+'>'+items.map(x=>'<li>'+inlineBrief(task,x.replace(pat,''))+'</li>').join('')+'</'+tag+'>');
    } else blocks.push('<p>'+inlineBrief(task,line)+'</p>');
  }
  return blocks.join('');
}
function renderBrief(task) {
  const brief=lang(task.ref,task.brief_en) || '';
  const names={};
  for (const m of brief.matchAll(/\[([^\]]+)\]\((?:inputs\/)?attachments\/([^)]+)\)/g)) names[m[2]]=m[1];
  const attachments=(task.att || []).map((a,i)=>{
    const copy=lang(a.zh || a.text,a.text);
    const label=names[a.name] || (copy || '').match(/^#\s+([^\n]+)/)?.[1] || a.name;
    return '<details class="brief-file" data-file="'+i+'"><summary>'+esc(label)+'</summary><div>'+briefMarkdown(task,copy)+'</div></details>';
  }).join('');
  const refs=Object.entries(task.prompt_references || {}).filter(([name])=>!brief.includes(name) && !(task.att||[]).some(a=>String(a.text).includes(name)||String(a.zh).includes(name)));
  const more=refs.length ? '<details class="brief-file"><summary>'+lang('参考素材','Reference files')+'</summary><div class="reference-links">'+refs.map(([name,url])=>'<a href="'+esc(mediaLink(url))+'" target="_blank" rel="noopener">'+esc(name)+'</a>').join('')+'</div></details>' : '';
  return '<section class="brief-block"><h2>'+lang('题面与交付要求','Task brief and deliverables')+'</h2>'+briefMarkdown(task,brief)+attachments+more+'</section>';
}
function mediaLink(url){return ExpertPages.viewer(url);}
function mediaImage(url,alt){return '<img loading="lazy" data-media="'+esc(url)+'" alt="'+esc(alt)+'">';}
function mediaVideo(url,label){
  return '<video muted playsinline controls preload="metadata" data-media="'+esc(url)+'" aria-label="'+esc(label)+'"></video>';
}
/* expert-motion-v1 */
// Files remain catalog IDs. The existing pages.js binds and releases the decrypted media.
const motionSettings = new WeakMap();
function overview(task,arm) {
  if (!task.motion) return stillOverview(task,arm);
  const stills = (task.views||[]).filter(v=>v.kind!=='video'&&!String(v.ref||'').endsWith('.mp4'));
  const gallery = stillOverview({...task,views:stills},arm);
  const title = lang('动作对比','Motion');
  const template = document.createElement('template');
  template.innerHTML=gallery;
  const images=template.content.querySelector('.overview-scroll');
  if (images) images.removeAttribute('id');
  return '<div class="overview-slot vm-slot"><section class="overview motion vm-panel" aria-label="'+title+'">'+
    '<h2>'+title+'</h2><button type="button" class="overview-toggle" aria-controls="comparison-media" aria-expanded="true">'+
    '<span>'+lang('收起','Hide')+'</span><span>'+lang('展开对比','Show views')+'</span></button>'+
    '<div id="comparison-media" class="vm-inner">'+
    '<div class="vm-head"><div class="vm-tabs">'+
    '<button type="button" data-vm="video" aria-pressed="true">'+lang('动作视频','Video')+'</button>'+
    (images?'<button type="button" data-vm="images" aria-pressed="false">'+lang('多视图','Views')+'</button>':'')+
    '</div><div class="vm-selectors"></div></div>'+
    '<div class="vm-player"><div class="vm-pair"></div>'+
    '<div class="vm-control">'+
    '<button type="button" data-vm="play" disabled>'+lang('播放','Play')+'</button>'+
    '<button type="button" data-vm="prev" disabled>'+lang('上一帧','Prev')+'</button>'+
    '<button type="button" data-vm="next" disabled>'+lang('下一帧','Next')+'</button>'+
    '<select data-vm="speed" aria-label="'+lang('播放速度','Playback speed')+'">'+
    '<option value="1">'+lang('原速 1×','1×')+'</option><option value=".5">'+lang('慢放 0.5×','0.5×')+'</option>'+
    '<option value=".25">'+lang('慢放 0.25×','0.25×')+'</option></select>'+
    '<div class="vm-seek"><input type="range" min="0" max="1" value="0" step="0.001" disabled aria-label="'+lang('同秒定位','Seek both videos')+'">'+
    '<span class="vm-clock">0.00 / —</span></div>'+
    '<button type="button" data-vm="expand">'+lang('放大','Enlarge')+'</button></div>'+
    '<div class="vm-hint" role="status"></div></div>'+
    (images?images.outerHTML:'')+'</div></section></div>';
}

function bindMotion(sheet,task,arm) {
  const box=sheet.querySelector('.vm-panel');
  if (!box) return;
  const current=task.motion;
  const get=q=>box.querySelector(q), button=k=>get('[data-vm="'+k+'"]');
  const slot=box.parentElement, pair=get('.vm-pair'), speed=button('speed'), seek=get('.vm-seek input');
  const hints=get('.vm-hint'), clock=get('.vm-clock'), selectors=get('.vm-selectors');
  const valid=v=>v && /^[0-9a-f]{40}\.mp4$/i.test(v.src);
  const state=motionSettings.get(task)||{time:0,rate:1,side:'side',gallery:false,mode:'both'};
  motionSettings.set(task,state);
  const angles=Object.entries(current.refs||{}).filter(([,v])=>valid(v));
  if (!angles.some(([k])=>k===state.side)) state.side=angles[0]?.[0]||'';
  const options=arms.filter(k=>valid(current.answers?.[k]));
  let selected=arm||options[0], playing=false, job=0, raf=0, files=[], loaded=[], duration=0;
  const frameRate=v=>Number.isFinite(+v?.fps)&&+v.fps>0?+v.fps:0;
  const labels={side:lang('侧面','Side'),front:lang('正面','Front'),main:lang('主视','Main')};
  const pause=()=>{
    ++job; playing=false;
    cancelAnimationFrame(raf);
    for (const f of files) f.el.pause();
    button('play').textContent=lang('播放','Play');
  };
  const speedKey=state.rate===1?'1':state.rate===.5?'.5':'.25';
  speed.value=speedKey;
  function selector(title,items,active,change) {
    const s=document.createElement('select');
    s.setAttribute('aria-label',title);
    for(const [k,label] of items)s.add(new Option(label,k));
    s.value=active;
    s.onchange=()=>change(s.value);
    selectors.append(s);
    return s;
  }
  function controls() {
    selectors.replaceChildren();
    const ref=angles.find(([k])=>k===state.side)?.[1]||current.ref;
    const ans=current.answers?.[selected];
    if (angles.length>1) selector(lang('参考角度','Reference angle'),
      angles.map(([k])=>[k,lang('参考 · ','Ref · ')+(labels[k]||k)]),state.side,k=>{state.side=k;mount();});
    const choices=arms.filter(k=>options.includes(k)||arm===k);
    if (choices.length>1) selector(lang('作答视频','Submission video'),choices.map(k=>[k,classify(k)]),selected,k=>{
      const tab=[...sheet.querySelectorAll('.arm-tabs [data-arm]')].find(b=>b.dataset.arm===k);
      if (tab&&k!==arm&&!document.fullscreenElement&&!box.classList.contains('vm-expanded')) {
        pause();tab.click();return;
      }
      selected=k;mount();
    });
    const mode=valid(ref)&&valid(ans)?state.mode:valid(ref)?'ref':'answer';
    if (valid(ref)&&valid(ans)) selector(lang('对比方式','Comparison mode'),[
      ['both',lang('同秒对比','Synced')],['ref',lang('仅参考','Reference')],['answer',lang('仅作答','Submission')]
    ],mode,k=>{state.mode=k;mount();});
    return {ref,ans,mode};
  }
  function update() {
    const s=state.time;
    seek.value=String(s);
    clock.textContent=s.toFixed(2)+' / '+(duration?duration.toFixed(2)+' s':'—');
    for (const f of loaded) {
      const t=Math.min(s,f.el.duration);
      const fps=frameRate(f.info);
      const frame=fps?Math.min(+f.info.frames||Math.round(f.el.duration*fps),Math.floor(t*fps+1e-5)+1):0;
      f.output.textContent=(frame?lang('第 '+frame+' 帧','F '+frame)+' · ':'')+t.toFixed(2)+' s'+
        (t>=f.el.duration&&duration>t?lang(' · 结束',' · End'):'');
    }
  }
  function seekAll(t) {
    pause();
    if (!duration) return;
    state.time=Math.max(0,Math.min(t,duration));
    for (const f of loaded) f.el.currentTime=Math.min(f.el.duration,state.time);
    update();
  }
  function updateReady() {
    if (!box.isConnected) return;
    loaded=files.filter(f=>!f.failed&&Number.isFinite(f.el.duration)&&f.el.duration>0);
    const ready=files.length>0&&files.every(f=>f.failed||loaded.includes(f))&&loaded.length>0;
    const stepInfo=loaded.find(f=>f.answer)||loaded[0];
    duration=Math.max(0,...loaded.map(f=>f.el.duration));
    seek.max=String(duration||1);
    seek.disabled=button('play').disabled=!ready;
    const fps=frameRate(stepInfo?.info);
    for(const dir of ['prev','next']) {
      const el=button(dir);
      el.disabled=!ready||!fps;
      el.title=fps?(stepInfo.answer?classify(selected):lang('参考','Reference'))+' · '+fps+' fps':lang('未提供帧率','Frame rate unavailable');
    }
    if (ready) seekAll(state.time);
    else update();
  }
  function step(dir) {
    const fps=frameRate((loaded.find(f=>f.answer)||loaded[0])?.info);
    if(!fps||!duration)return;
    const p=state.time*fps;
    seekAll((dir>0?Math.floor(p+1e-5)+1:Math.ceil(p-1e-5)-1)/fps);
  }
  async function play() {
    if (playing) {pause();return;}
    if (!duration||button('play').disabled)return;
    if (state.time>=duration-.001)seekAll(0);
    const token=++job;
    const running=loaded.filter(f=>state.time<f.el.duration);
    const master=running.reduce((a,b)=>a.el.duration>=b.el.duration?a:b);
    playing=true;
    button('play').textContent=lang('暂停','Pause');
    function tick() {
      if (job!==token)return;
      if (!box.isConnected||slot.classList.contains('folded')||document.hidden) {pause();return;}
      state.time=master.el.currentTime;
      for (const f of running) if(f!==master) {
        const goal=Math.min(state.time,f.el.duration);
        if(!f.el.seeking&&Math.abs(f.el.currentTime-goal)>.065) {
          f.el.currentTime=goal;
          if(f.el.paused&&goal<f.el.duration) f.el.play().catch(()=>{});
        }
      }
      update();
      if (master.el.ended||master.el.paused) {seekAll(state.time);return;}
      raf=requestAnimationFrame(tick);
    }
    try {
      await Promise.all(running.map(f=>{f.el.muted=true;f.el.playbackRate=state.rate;return f.el.play();}));
      if(token===job)tick();
    } catch {
      if (token!==job)return;
      pause();
      hints.textContent=lang('无法播放，请重试或单独打开视频。','Unable to play. Retry or open a video separately.');
    }
  }
  const failureObserver=new MutationObserver(records=>{
    for(const r of records)if(r.target.title)files.find(f=>f.el===r.target)?.fail();
  });
  function append(info,answer) {
    if(!valid(info))return;
    const card=document.createElement('figure'), title=document.createElement('figcaption');
    const name=answer?classify(selected):lang('参考','Reference');
    const kind=answer?(info.kind==='render'?lang('工程渲染','Render'):lang('原片','Original')):labels[state.side];
    const link=document.createElement('a'), output=document.createElement('span');
    link.textContent=name+(kind?' · '+kind:'')+' ↗';
    link.href=mediaLink(info.src);link.target='_blank';link.rel='noopener noreferrer';
    link.title=lang('在新窗口打开视频','Open video separately');
    output.textContent=lang('载入中','Loading');
    title.append(link,output);
    const el=document.createElement('video');
    el.playsInline=true;el.muted=true;el.preload='auto';el.dataset.media=info.src;
    el.setAttribute('aria-label',name);
    const file={el,info,answer,output,failed:false,fail(){
      if(file.failed||!files.includes(file))return;
      file.failed=true;
      output.textContent=lang('加载失败','Failed');
      const retry=document.createElement('button');
      retry.type='button';retry.textContent=lang('重新加载','Retry');retry.onclick=mount;
      el.replaceWith(retry);
      updateReady();
    }};
    failureObserver.observe(el,{attributes:true,attributeFilter:['title']});
    el.onerror=file.fail;
    el.onloadedmetadata=()=>{if(files.includes(file))updateReady();};
    el.onclick=play;
    card.append(title,el);
    pair.append(card);
    files.push(file);
  }
  function mount() {
    pause();failureObserver.disconnect();
    files=[];loaded=[];duration=0;
    pair.replaceChildren();
    const {ref,ans,mode}=controls();
    const notices=[];
    if(!valid(ans))notices.push(lang('当前作答暂无视频。','No video for this submission.'));
    if(!valid(ref))notices.push(lang('暂无参考视频。','No reference video.'));
    if(selected&&arm&&selected!==arm)notices.push(lang('仅预览 '+classify(selected)+'，评分对象仍为 '+classify(arm)+'。','Previewing '+classify(selected)+'. Ratings still apply to '+classify(arm)+'.'));
    hints.textContent=notices.join(' ');
    if(mode!=='answer')append(ref,false);
    if(mode!=='ref')append(ans,true);
    pair.classList.toggle('vm-single',files.length<2);
    get('.vm-control').hidden=!files.length;
    updateReady();
  }
  function setView(gallery) {
    state.gallery=Boolean(gallery&&button('images'));
    if(state.gallery)pause();
    box.classList.toggle('motion',!state.gallery);
    box.classList.toggle('vm-gallery',state.gallery);
    button('video').setAttribute('aria-pressed',String(!state.gallery));
    button('images')?.setAttribute('aria-pressed',String(state.gallery));
    get('h2').textContent=state.gallery?lang('多视图','Views'):lang('动作对比','Motion');
    if(!state.gallery&&!files.length)mount();
    if(slot.classList.contains('floating')) positionOverview();
  }
  button('video').onclick=()=>setView(false);
  if(button('images'))button('images').onclick=()=>setView(true);
  button('play').onclick=play;
  button('prev').onclick=()=>step(-1);
  button('next').onclick=()=>step(1);
  speed.onchange=()=>{state.rate=Number(speed.value);for(const f of loaded)f.el.playbackRate=state.rate;};
  seek.oninput=()=>seekAll(Number(seek.value));
  get('.overview-toggle').addEventListener('click',pause);
  const expand=button('expand');
  function zoom(on) {
    box.classList.toggle('vm-expanded',on);
    expand.textContent=on?lang('缩小','Shrink'):lang('放大','Enlarge');
    expand.setAttribute('aria-pressed',String(on));
  }
  expand.onclick=async()=>{
    if (document.fullscreenElement===box) {await document.exitFullscreen().catch(()=>{});return;}
    if (box.classList.contains('vm-expanded')) {zoom(false);return;}
    if (box.requestFullscreen&&document.fullscreenEnabled) {
      try {await box.requestFullscreen();return;} catch {}
    }
    zoom(true);
  };
  box.onfullscreenchange=()=>zoom(document.fullscreenElement===box);
  box.onkeydown=e=>{
    if(e.key==='Escape'&&box.classList.contains('vm-expanded'))zoom(false);
    if(e.target.matches('input,select,button,a')||state.gallery)return;
    if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();step(e.key==='ArrowRight'?1:-1);}
    if(e.key===' '){e.preventDefault();play();}
  };
  pair.tabIndex=0;
  pair.setAttribute('aria-label',lang('空格播放或暂停，方向键逐帧查看','Space to play or pause. Left and right to step.'));
  const shortcut=document.createElement('button');
  shortcut.className='review-jump';shortcut.type='button';
  shortcut.textContent=lang('查看动作视频 ↓','Watch motion ↓');
  shortcut.onclick=()=>{
    if(slot.classList.contains('folded'))get('.overview-toggle').click();
    setView(false);
    window.scrollBy(0,slot.getBoundingClientRect().top-$('top').offsetHeight-10);
  };
  sheet.querySelector('.review-links')?.prepend(shortcut);
  setView(state.gallery);
}

function stillOverview(task,arm) {
  const labels = {
    preview:lang('整体','Overview'), front:lang('正面','Front'), side:lang('侧面','Side'),
    top:lang('俯视','Top'), close:lang('近景','Close-up'), left:lang('左侧','Left'),
    back:lang('背面','Back'), clay:lang('灰模','Clay'), timeline:lang('动作序列','Motion sequence')
  };
  const ids = task.delivery_source === 'animal' ? ['delivery']
    : task.delivery_source === 'bodyrom' ? ['front','left','back','clay','timeline']
    : ['preview','front','side','top','close'];
  const views = ids.map(id=>task.views?.find(v=>v.id===id && v.ref)).filter(Boolean);
  if (!views.length) return '';
  const video = views[0].kind === 'video';
  const rows = [['ref',lang('参考','Reference')]];
  if (arm) rows.push([arm,classify(arm)]);
  function row([slot,label]) {
    const header = '<div class="overview-label">'+esc(label)+'</div>';
    if (!views.some(v=>v[slot])) {
      return header+'<div class="overview-empty">'+lang('本次交付没有可展示的画面。','No visual submission was delivered.')+'</div>';
    }
    return header+views.map(view=>{
      const url = view[slot];
      if (!url) return '<span class="missing-view">—</span>';
      if (video) return mediaVideo(url,label);
      const alt = label+' · '+labels[view.id];
      return '<a class="overview-image" target="_blank" rel="noopener" href="'+esc(mediaLink(url))+'">'+mediaImage(url,alt)+'</a>';
    }).join('');
  }
  const headings = video ? '' : '<span></span>'+views.map(view=>'<span>'+labels[view.id]+'</span>').join('');
  const title = video ? lang('动作对比','Motion comparison') : lang('整体对比','Overall comparison');
  return '<div class="overview-slot"><section class="overview'+(video?' motion':'')+'" aria-label="'+title+'">'+
    '<h2>'+title+'</h2><button type="button" class="overview-toggle" aria-controls="comparison-media" aria-expanded="true">'+
    '<span>'+lang('收起','Hide')+'</span><span>'+lang('展开对比','Show views')+'</span></button>'+
    '<div class="overview-scroll" id="comparison-media"><div class="overview-grid'+(video?' video-grid':'')+
    '" style="--views:'+views.length+';--rows:'+rows.length+'">'+headings+rows.map(row).join('')+'</div></div></section></div>';
}

// Keep the original media nodes (including playing videos) when the panel floats.
function positionOverview() {
  const slot=document.querySelector('#sheet .overview-slot');
  if (!slot) return;
  const box=slot.getBoundingClientRect(), top=$('top').offsetHeight;
  if (box.top>top) {
    if (slot.classList.contains('floating') || slot.classList.contains('folded')) {
      slot.classList.remove('floating','folded');
      slot.removeAttribute('style');
      slot.querySelector('.overview-toggle').setAttribute('aria-expanded','true');
    }
    return;
  }
  if (!slot.classList.contains('floating')) {
    // Reserve the full-size panel's place so the criteria never jump on scroll.
    slot.style.height=box.height+'px';
    slot.style.setProperty('--panel-left',box.left+'px');
    slot.style.setProperty('--panel-width',box.width+'px');
    slot.classList.add('floating');
  }
  const remaining=Math.max(0,Math.round(box.bottom-top))+'px';
  if (slot.style.getPropertyValue('--remaining')!==remaining) slot.style.setProperty('--remaining',remaining);
}
const comparisonSizes=new ResizeObserver(entries=>{
  const sheet=$('sheet');
  if (!sheet) return;
  for (const {target} of entries) {
    if (target.id==='top') sheet.style.setProperty('--nav-height',target.offsetHeight+'px');
    if (target.classList.contains('review-totals')) sheet.style.setProperty('--totals-height',target.offsetHeight+'px');
  }
  positionOverview();
});
function bindOverview(sheet) {
  comparisonSizes.disconnect();
  sheet.style.setProperty('--nav-height',$('top').offsetHeight+'px');
  comparisonSizes.observe($('top'));
  const totals=sheet.querySelector('.review-totals');
  if (totals) {
    sheet.style.setProperty('--totals-height',totals.offsetHeight+'px');
    comparisonSizes.observe(totals);
  }
  const slot=sheet.querySelector('.overview-slot');
  if (!slot) return;
  const button=slot.querySelector('.overview-toggle');
  button.onclick=()=>{
    const folded=slot.classList.toggle('folded');
    button.setAttribute('aria-expanded',String(!folded));
  };
  positionOverview();
}
window.addEventListener('scroll',positionOverview,{passive:true});
window.addEventListener('resize',()=>{
  const slot=document.querySelector('#sheet .overview-slot.floating');
  if (slot) {
    slot.classList.remove('floating');
    slot.removeAttribute('style');
  }
  positionOverview();
});

function scoredArms(task) {
  return Object.keys(task.answer_scores || {}).filter(arm => Number.isFinite(judgeScore(task, arm)) || task.visible_pending?.includes(arm));
}

function judgeScore(task, arm) {
  const values = task.answer_scores?.[arm];
  const info = task.score_details?.[arm];
  const value = values?.sol;
  if (info?.revision!=='v4.3' || !Number.isFinite(value) || value<0 || value>100) return;
  return value;
}

function modelScore(task, arm) {
  const values = task.answer_scores?.[arm];
  if (!values) return '';
  const info = task.score_details?.[arm];
  const card = content => '<div class="answer-score" data-score-for="'+esc(arm)+'">'+content+'</div>';
  if (!Number.isFinite(judgeScore(task,arm))) return '';
  const score = Number.isFinite(values.terra)
    ? '<span>'+lang('Terra 补充裁判','Terra')+' <strong>'+values.terra.toFixed(2)+' / 100</strong></span>'
    : '';
  const notes = [];
  if (info) notes.push('v4.3');
  if (info?.source==='engineering_observations') notes.push(lang('评分依据为工程实测和已有图像观察记录。下方图片供浏览。','Based on project measurements and recorded visual observations. Images below are provided for viewing.'));
  if (info?.reason === 'empty') notes.push(lang('提交目录中没有可评工程或展示文件。','No assessable project or presentation was delivered.'));
  if (info?.reason === 'deducted') notes.push(lang('已交付，扣分前得 '+info.before_penalty.toFixed(2)+' 分，扣分后按 0 分计。','Delivered. Earned '+info.before_penalty.toFixed(2)+' points before deductions. Final score floored at zero.'));
  if (info?.reason === 'unearned') notes.push(lang('已交付，可评得分项均未得分。','Delivered. No credit on assessable items.'));
  if (info?.reason === 'hurdle') notes.push(lang('触发一票否决项。','A mandatory requirement failed.'));
  if (info?.repaired) notes.push(lang('原版缺判，已按原条件补判','Missing original penalty rulings completed'));
  if (Number.isFinite(info?.debit)) {
    const items = Object.entries(info.penalties).map(([key,value]) => key+' −'+value.toFixed(2)).join(' · ');
    notes.push(lang('已计入独立扣分 ','Includes independent deductions of ')+info.debit.toFixed(2)+lang(' 分',' pts')+(items?'  ('+items+')':''));
  }
  return score || notes.length ? card(score+(notes.length?'<span class="score-note">'+esc(notes.join(' · '))+'</span>':'')) : '';
}




function condition(label, value) {
  if (Array.isArray(value)) {
    return value.length ? `<div class="condition">${label}<ul>${value.map(line => `<li>${esc(line)}</li>`).join('')}</ul></div>` : '';
  }
  return value ? `<div class="condition">${label}：${esc(value)}</div>` : '';
}

const lang = (zh, en) => model.rubricLanguage === 'en' ? en : zh;
const local = text => text?.[model.rubricLanguage] ?? text?.zh ?? '';
const num = value => Number.isFinite(value) ? Number(value.toFixed(6)).toString() : '';
const viewNames = {front:'正面',side:'侧面',top:'顶部',close:'近景',preview:'整体预览',native:'原生工程',rear:'背面',reverse:'反向',underside:'底部',delivery_hero:'交付主视图',power_detail:'电源细节',rear_detail:'后部细节'};
const viewName = id => model.rubricLanguage === 'zh' && viewNames[id] ? viewNames[id] + ' (' + id + ')' : id;

function choiceField(task,section,key,legend,values,value,enabled,labels) {
  const name=task.task+':'+section+':'+key;
  const choices=values.map((n,i)=>'<label title="'+esc(labels[i])+'"><input type="radio" name="'+esc(name)+'" data-section="'+section+'" data-key="'+esc(key)+'" value="'+n+'" aria-label="'+esc(legend+' '+n+' '+labels[i])+'" '+(value===n?'checked ':'')+(enabled?'':'disabled')+'><span>'+n+'</span></label>').join('');
  const clear=enabled?'<button class="mark-clear" type="button" data-clear="'+section+'" data-key="'+esc(key)+'" '+(value==null?'hidden':'')+'>'+lang('清除','Clear')+'</button>':'';
  const old=value!=null && !values.includes(value)?'<small>'+lang('已存评分','Saved rating')+' '+esc(typeof value==='number'?value:lang('无法判断','Unjudgeable'))+'</small>':'';
  return '<fieldset class="quick-mark"><legend>'+esc(legend)+'</legend><div class="grade-choices">'+choices+'</div>'+old+clear+'</fieldset>';
}
function weightSelect(task, entry, enabled) {
  const original = Math.abs(entry.rubric?.weight ?? entry.w);
  const weight = model.state._weights?.[task.task]?.[entry.id] ?? original;
  const label = entry.id + ' ' + (entry.w < 0 ? lang('扣分权重','Penalty weight') : lang('条目权重','Criterion weight'));
  const options = [3, 7, 10].map(value =>
    '<option value="'+value+'"'+(weight === value ? ' selected' : '')+'>'+value+'</option>'
  ).join('');
  const fallback = [3, 7, 10].includes(weight) ? '' : '<option hidden selected disabled>'+esc(weight)+'</option>';
  return '<select class="weight-select" data-section="_weights" data-key="'+esc(entry.id)+'" aria-label="'+esc(label)+
    '" title="'+esc(label+lang('，原始权重 ',' · original weight ')+original)+'"'+(enabled ? '' : ' disabled')+'>'+fallback+options+'</select>';
}
function nativeCard(task,e,arm,enabled){
  const key=arm+':'+e.id, labels=e.w<0?lang(['未出现','部分出现','完全出现'],['Absent','Partial','Full']):lang(['未达到','部分达到','完全达到'],['Not met','Partly met','Met']);
  const note=model.state._arm_notes?.[task.task]?.[key];
  return choiceField(task,'_anchors',key,e.w<0?lang('问题严重程度','Defect severity'):lang('作答达成度','Submission rating'),[0,0.5,1],currentRating(task.task,key),enabled,labels)+(note?'<small>'+esc(note)+'</small>':'');
}

function panelOptions(bundle, id) {
  const panels=new Map();
  for (const indices of Object.values(bundle?.items?.[id] || {})) {
    for (const i of indices) {
      const plate=bundle.plates[i];
      if (!plate?.pair && !(plate?.reference?.length && plate?.answer?.length)) continue;
      const key=plate.pair || JSON.stringify([plate.reference,plate.answer]);
      if (!panels.has(key)) panels.set(key,plate);
    }
  }
  return [...panels.values()];
}
function criterionEvidence(task,arm,row) {
  if (!arm) return '';
  const bundle=task.judge_evidence?.[arm], panels=panelOptions(bundle,row.id);
  const start='<div class="group-evidence criterion-evidence" data-for="'+esc(row.id)+'">';
  if (!panels.length) return start+'<p class="no-plate">'+(bundle?.gate ? lang('本次交付未使用图像评分。','This submission was graded without images.') : lang('本条暂无对应的评分图。','No comparison image is available for this criterion.'))+'</p></div>';
  const sides=lang('左为参考，右为当前作答','Reference on the left, selected submission on the right');
  function imageLink(file,label) {
    return '<a class="review-image" target="_blank" rel="noopener" href="'+esc(mediaLink(file))+'">'+mediaImage(file,label)+'</a>';
  }
  const cards=panels.map(plate=>{
    const name=local(plate.title) || (typeof plate.title==='string'?plate.title:plate.code);
    const title=plate.round ? (local(row.rubric?.expert_copy?.title) || name) :
      (/^D[A-Z]*\d/i.test(plate.code) && name!==plate.code ? plate.code+' · '+name : name);
    const images=plate.pair ? imageLink(plate.pair,title+' · '+sides) :
      '<div class="paired-views">'+[[plate.reference,lang('参考','Reference')],[plate.answer,classify(arm)]].map(([files,label])=>
        '<div>'+files.map(f=>imageLink(f,title+' · '+label)).join('')+'</div>').join('')+'</div>';
    return '<figure class="plate" data-view-code="'+esc(plate.code)+'"><figcaption>'+esc(title)+'</figcaption>'+images+'</figure>';
  });
  const heading=lang('评分对照图 · '+cards.length+' 组','Grading evidence · '+cards.length);
  return start+'<div class="plate-bar"><strong>'+esc(row.id)+' · '+heading+'</strong><span>'+sides+lang(' · 点击放大',' · Click to enlarge')+'</span></div>'+
    '<div class="plate-grid">'+cards.join('')+'</div></div>';
}
function scoreTabs(task, available, selected) {
  if (!available.length) return '';
  const tabs = available.map(arm=>{
    if (!Number.isFinite(judgeScore(task,arm))) {
      const n=task.score_details?.[arm]?.displayScore;
      const cap=judgeScore(task,'A');
      const label=Number.isFinite(n)&&Number.isFinite(cap)?'<strong>'+Math.min(n,cap).toFixed(2)+'</strong> / 100':'—';
      return '<button type="button" data-arm="'+esc(arm)+'" aria-pressed="'+(arm===selected)+'"><span>'+esc(classify(arm))+'</span><span class="judge-points">'+label+'</span></button>';
    }
    const delivery = task.score_details?.[arm]?.reason === 'empty' || task.judge_evidence?.[arm]?.gate;
    const judge = delivery ? lang('交付检查','Delivery check') : task.score_details?.[arm] ? '6.2-Sol' : task.delivery_source === 'animal' ? lang('原评分','Original') : lang('6.2-Sol 原评分','6.2-Sol original');
    return '<button type="button" data-arm="'+esc(arm)+'" aria-pressed="'+(arm===selected)+'">'+
      '<span>'+esc(classify(arm))+'</span><span class="judge-points">'+judge+' <strong>'+
      judgeScore(task,arm).toFixed(2)+'</strong> / 100</span></button>';
  }).join('');
  return '<h2>'+lang('选择作答','Select a submission')+'</h2><div class="arm-tabs" role="group">'+tabs+'</div>'+modelScore(task,selected);
}
// Expert-specific revisions use the existing _notes API. A distinct key per
// stage, criterion and language leaves original rubrics and answer labels intact.
const rubricEdits = (() => {
  const levels = [0,0.5,1];
  let comparison = null;
  const localize = (value, language) => typeof value === 'string' ? value :
    value?.[language] ?? value?.zh ?? value?.en ?? '';
  const ref = (task,kind,id,language) => ['zones43',task.task,kind,id,language].join('/');
  function keyFor(task,kind,id,language) {
    let hash = 2166136261;
    const identity = ref(task,kind,id,language);
    for (const c of 'expert-text/v1/'+identity) hash = Math.imul(hash ^ c.charCodeAt(0),16777619);
    const prefix = 'N-'+(hash>>>0).toString(16).padStart(8,'0');
    const notes = model.state._notes?.[task.task] || {};
    for (let n=0;n<128;n++) {
      const key = n ? 'N-'+((hash+n)>>>0).toString(16).padStart(8,'0') : prefix;
      if (!notes[key]) return {key};
      try {
        const note = JSON.parse(notes[key]);
        if (note.type==='expert-text/v1' && note.identity===identity) return {key,fields:note.fields};
      } catch {}
    }
    throw Error('Unable to reserve a rubric text field');
  }
  function content(task,kind,id,language=model.rubricLanguage,base=false) {
    const translate = v => localize(v,language);
    const note=base ? undefined : keyFor(task,kind,id,language).fields;
    if (kind==='stage') {
      const original = task.groups[id] || {};
      return {title:note?.title || translate(original.title) || id};
    }
    const e=entries(task).find(x=>x.id===id);
    if (!e) return {};
    const spec=e.rubric || {}, copy=spec.expert_copy || {};
    const old=model.state._rubrics?.[task.task]?.[id];
    const original={
      title:(language==='zh' && old?.desc) || translate(copy.title) || translate(spec.title) || e.desc || id,
      guide:translate(copy.guide) || translate(spec.description),
      '0':translate(spec.anchors?.['0']),
      '0.5':translate(spec.anchors?.['0.5']) || translate(copy.half),
      '1':translate(spec.anchors?.['1'])
    };
    return {...original,...note};
  }
  const editButton=(kind,id,changed)=>!model.expert || !model.loaded?'':'<button type="button" class="text-edit'+(changed?' edited':'')+'" '+
    'data-rubric-kind="'+kind+'" data-rubric-id="'+esc(id)+'" aria-label="'+
    esc(lang(kind==='stage'?'编辑阶段名':'编辑子项与评分标准',kind==='stage'?'Edit stage name':'Edit criterion and scoring criteria')+' '+id)+'">'+
    (changed?lang('已编辑','Edited'):lang('编辑','Edit'))+'</button>';
  function heading(task,id,name) {
    const gid=id==='penalties'?'PENALTY':id;
    const stage=task.groups[gid];
    const actual=stage ? content(task,'stage',gid).title : name;
    const adjusted=keyFor(task,'stage',gid,model.rubricLanguage).fields;
    const weight=stage?.weight>0 ? '<span class="stage-weight" data-capacity="'+esc(gid)+'">'+num(stage.weight)+lang(' 分',' pts')+'</span>' : '';
    return '<div class="stage-line"><h3 tabindex="-1">'+(stage?.tier ? esc(gid.slice(-2))+' · ':'')+esc(actual)+'</h3>'+weight+
      (stage ? editButton('stage',gid,adjusted) : '')+
      '<span class="stage-unit" data-stage-unit="'+esc(gid)+'"></span>'+
      '<span data-stage-total="'+esc(gid)+'"></span></div>';
  }
  function row(task,e,arm,enabled) {
    const rule=content(task,'item',e.id);
    const changed=keyFor(task,'item',e.id,model.rubricLanguage).fields;
    const key=arm+':'+e.id, value=arm?currentRating(task.task,key):null;
    const editable=arm && enabled;
    const choices=levels.map(level=>{
      const words=rule[String(level)] || lang('本档标准待补充','Description pending');
      const input=arm ? '<input type="radio" name="'+esc(task.task+':_anchors:'+key)+'" data-section="_anchors" data-key="'+
        esc(key)+'" value="'+level+'" aria-label="'+esc(e.id+' '+level+' '+words)+'"'+(value===level?' checked':'')+
        (editable?'':' disabled')+'>' : '';
      return '<label data-level="'+level+'">'+input+'<b>'+level+'</b><span>'+esc(words)+'</span></label>';
    }).join('');
    const clear=editable?'<button class="mark-clear" type="button" data-clear="_anchors" data-key="'+esc(key)+'"'+(value==null?' hidden':'')+'>'+lang('清除评分','Clear rating')+'</button>':'';
    const legacy=value!=null && !levels.includes(value) ? '<small>'+lang('已存评分','Saved rating')+' '+esc(typeof value==='number'?value:lang('无法判断','Unjudgeable'))+'</small>':'';
    const extra=model.state._arm_notes?.[task.task]?.[key];
    return '<article class="review-row stage-entry" data-criterion="'+esc(e.id)+'"><div class="criterion-copy">'+
      '<div class="criterion-meta"><span class="criterion-id">'+esc(e.id)+'</span><label class="weight-caption">'+
      (e.w<0?lang('扣分权重','Penalty weight'):lang('满分','Points'))+
      weightSelect(task,e,enabled)+'</label><span class="item-allocation" hidden></span>'+
      '<h4>'+esc(rule.title)+'</h4>'+editButton('item',e.id,changed)+'</div>'+
      (rule.guide && rule.guide!==rule.title && rule.guide!==task.groups[e.rubric?.budget_group]?.scope ? '<p class="entry-instruction">'+esc(rule.guide)+'</p>' : '')+
      (e.min?condition(lang('专家补充条件','Expert condition'),e.min):'')+(e.pass?condition(lang('专家补充说明','Expert note'),e.pass):'')+
      '</div><fieldset class="quick-mark level-list"><legend>'+esc(rule.title)+'</legend><div class="level-choices">'+choices+'</div>'+
      legacy+clear+'</fieldset>'+(extra?'<small>'+esc(extra)+'</small>':'')+
      '<div class="sol-line" hidden></div></article>';
  }
  function zones(task) {
    const titles=['','形体构建','机理与结构','细节与精修'];
    const groups=Object.entries(task.groups).filter(([id,g])=>g.tier);
    return '<nav class="zone-guide" aria-label="资产分区"><div><strong>资产分区与验收范围</strong><small>'+'v4.3'+'</small></div>'+
      [1,2,3].map(t=>'<section><b>'+titles[t]+' · '+groups.filter(([id,g])=>g.tier===t).reduce((sum,[id,g])=>sum+g.weight,0)+' 分</b>'+
        groups.filter(([id,g])=>g.tier===t).map(([id,g])=>'<button data-step="'+esc(id)+'" type="button"><strong>'+esc(id.slice(-2))+'　'+esc(g.area)+'</strong><span>'+esc(g.scope)+'</span></button>').join('')+'</section>').join('')+'</nav>';
  }
  function toolbar(task,arm) {
    const id=task.task+'/'+arm;
    if (comparison!==id) comparison=null;
    return '<p class="scoring-help">'+lang(
      '单项实得为满分乘所选档值。各步分数直接相加，最后减去独立扣分。分区表显示默认分值，改权后按当前满分累加。未评项留空。',
      'Multiply each item by its selected level, sum the steps and subtract independent deductions. The map shows default weights. Unrated items remain blank.')+
      '</p><div class="review-totals"><span class="live-title">'+esc(arm?classify(arm):lang('当前题目','Task'))+'</span>'+
      '<output data-expert-total aria-live="polite"></output>'+
      '<span class="total-meta"></span>'+
      '<button type="button" class="compare-sol" aria-expanded="false" data-compare-sol></button></div>';
  }
  function calculate(task,arm,entries) {
    let penalty=0,marked=0;
    const stages={}, allocations={};
    for (const e of entries) {
      const value=arm?currentRating(task.task,arm+':'+e.id):null;
      const chosen=model.state._weights?.[task.task]?.[e.id];
      const override=[3,7,10].includes(chosen)?chosen:null;
      const group=e.rubric?.budget_group;
      if (e.w<0) {
        const weight=[override,task.penalty_weights?.[arm]?.[e.id],e.rubric?.penaltyWeight,Math.abs(e.w)]
          .find(w=>Number.isFinite(w) && w>=0 && w<=100) ?? 0;
        allocations[e.id]={penalty:weight};
        if (!levels.includes(value)) continue;
        marked++;
        penalty+=value*weight;
        continue;
      }
      const baseline=Math.abs(e.rubric?.weight ?? e.w);
      const points=override??baseline;
      const s=stages[group] ||= {n:0,count:0,points:0,weight:0,custom:false};
      s.count++;s.weight+=points;
      s.custom ||= points!==baseline;
      allocations[e.id]={group,points,value};
      if (!levels.includes(value)) continue;
      s.n++;marked++;s.points+=points*value;
    }
    const positive=Object.values(stages).reduce((sum,s)=>sum+s.points,0);
    return {stages,allocations,positive,penalty,marked,count:entries.length,capacity:Object.values(stages).reduce((v,s)=>v+s.weight,0),total:Math.max(0,positive-penalty)};
  }
  function comparisonLine(rated,decision) {
    if(!decision)return '';
    const level=decision.value;
    const mine=levels.includes(rated)?String(rated):lang('未标','Unrated');
    const points=Number.isFinite(decision.points)
      ? ' ('+(decision.points>0?'+':'')+decision.points.toFixed(2)+lang(' 分',' pts')+')' : '';
    const badge=levels.includes(level)?' data-level="'+level+'"':'';
    const label=levels.includes(level)?String(level):lang('无法判断','Unassessable');
    const reason=localize(decision.reason,model.rubricLanguage);
    const basis=decision.basis==='review'?lang('复核理由','Review rationale'):
      decision.basis==='original'?lang('原扣分项判定依据','Original penalty assessment'):lang('评分理由','Scoring rationale');
    const source=decision.basis==='original'?lang('原判','Original'):decision.basis==='review'?lang('复核','Reviewed'):'6.2 Sol';
    return '<div class="sol-result"><span>'+lang('我 ','Mine ')+mine+'</span>'+
      '<strong class="sol-score"'+badge+'>'+source+' '+label+points+'</strong>'+
      '<span class="sol-mismatch">'+lang('与我的评分不同','Different from mine')+'</span></div>'+
      (reason?'<div class="sol-reason"><b>'+basis+'</b><span>'+esc(reason)+'</span></div>':'');
  }
  function update(task,arm,criteria) {
    const sheet=$('sheet'),bar=sheet?.querySelector('.review-totals');
    if (!bar)return;
    const score=calculate(task,arm,criteria), complete=score.marked===score.count && score.count>0;
    const short=lang('按已评项暂计','Estimate from rated items'), full=lang('专家总分','Expert score');
    const output=bar.querySelector('[data-expert-total]');
    output.textContent=(complete?full:short)+' '+(score.marked?score.total.toFixed(2):'—')+' / '+score.capacity;
    const meta=bar.querySelector('.total-meta');
    meta.textContent=lang('已评 ','Rated ')+score.marked+' / '+score.count+
      (score.marked ? lang('　正项 ','　Earned ')+score.positive.toFixed(2)+lang('　扣分 ','　Deductions ')+score.penalty.toFixed(2) : '');
    meta.title=lang('分步小计只汇总条目，不重复乘阶段权重。','Each item contributes once.');
    for (const slot of sheet.querySelectorAll('[data-capacity]')) {
      const stage=score.stages[slot.dataset.capacity];
      if(stage)slot.textContent=stage.weight+lang(' 分',' pts');
    }
    for (const slot of sheet.querySelectorAll('[data-stage-unit]')) {
      const stage=score.stages[slot.dataset.stageUnit];
      if(stage)slot.textContent=stage.count+lang(' 项',' items')+(stage.custom?lang(' · 已调整权重',' · Custom weights'):'');
    }
    for(const b of sheet.querySelectorAll('[data-step]'))b.onclick=()=>{
      const el=sheet.querySelector('[data-group="'+b.dataset.step+'"]');
      if(el){el.scrollIntoView({block:'start'});el.querySelector('h3')?.focus({preventScroll:true})}
    };
    for (const slot of sheet.querySelectorAll('[data-stage-total]')) {
      const sid=slot.dataset.stageTotal;
      const stage=score.stages[sid];
      slot.textContent=sid==='PENALTY'? (score.penalty?'−'+score.penalty.toFixed(2):'') :
        stage?.n ? stage.n+' / '+stage.count+lang(' 项　',' rated　')+stage.points.toFixed(2)+lang(' 分',' pts') : '';
    }
    const toggle=bar.querySelector('[data-compare-sol]');
    const open=comparison===task.task+'/'+arm;
    toggle.disabled=false;
    toggle.setAttribute('aria-expanded',String(open));
    toggle.textContent=open?lang('收起 Sol 对照','Hide Sol'):lang('展开 6.2 Sol 对照','Compare with 6.2 Sol');
    toggle.hidden=!arm || !task.sol_items?.[arm];
    toggle.disabled=toggle.hidden;
    for (const entry of sheet.querySelectorAll('[data-criterion]')) {
      const id=entry.dataset.criterion;
      const allocation=score.allocations[id], unit=entry.querySelector('.item-allocation');
      if(unit&&allocation){
        const stage=score.stages[allocation.group];
        unit.hidden=false;
        if(allocation.penalty!=null)unit.textContent=lang('满档扣 ','Full deduction ')+allocation.penalty.toFixed(2)+lang(' 分',' pts');
        else unit.textContent=levels.includes(allocation.value)?lang('实得 ','Earned ')+num(allocation.value*allocation.points)+lang(' 分',' pts'):'';
      }
      const target=entry.querySelector('.sol-line');
      if(!target)continue;
      const decision=task.sol_items?.[arm]?.[id];
      target.hidden=!decision;
      target.textContent='';
      if(!decision)continue;
      if(!open){
        target.classList.remove('different');
        const badge=document.createElement('strong');
        badge.className='sol-score';
        badge.dataset.level=String(decision.value);
        badge.textContent=(decision.basis==='original'?lang('原判','Original'):decision.basis==='review'?lang('复核','Reviewed'):'6.2 Sol')+' '+(decision.value??'—')+(Number.isFinite(decision.points)?' ('+(decision.points>0?'+':'')+decision.points.toFixed(2)+lang(' 分',' pts')+')':'');
        target.append(badge);
        continue;
      }
      const rated=currentRating(task.task,arm+':'+id);
      const assistant=task.sol_items?.[arm]?.[id];
      const result=assistant?.value;
      target.classList.toggle('different',levels.includes(rated) && Number.isFinite(result) && rated!==result);
      target.innerHTML=comparisonLine(rated,assistant);
    }
    toggle.onclick=()=>{
      comparison=open?null:task.task+'/'+arm;
      update(task,arm,criteria);
    };
  }
  function openEditor(task,button) {
    if (!model.expert || !model.loaded) { askName();return; }
    const kind=button.dataset.rubricKind, id=button.dataset.rubricId, language=model.rubricLanguage;
    const note=keyFor(task,kind,id,language);
    const values=content(task,kind,id,language);
    const original=content(task,kind,id,language,true);
    const fields=kind==='stage' ? [['title',lang('阶段名称','Stage name')]] : [
      ['title',lang('子项名称','Criterion name')],['guide',lang('评分说明','Scoring instructions')],
      ...levels.map(v=>[String(v),lang(v+' 档标准',v+' criterion')])];
    const d=document.createElement('dialog');
    d.className='rubric-dialog';
    d.setAttribute('aria-labelledby','rubric-dialog-title');
    d.innerHTML='<form><h2 id="rubric-dialog-title">'+lang('编辑','Edit')+' · '+esc(id)+'</h2>'+
      fields.map(([k,label])=>'<label>'+esc(label)+'<textarea name="'+k+'" rows="'+(k==='title'?1:3)+'"'+
        (k==='guide'?'':' required')+' maxlength="4000">'+esc(values[k] || '')+'</textarea></label>').join('')+
      '<div class="dialog-error" role="alert"></div><footer><button type="button" data-default>'+lang('恢复原文','Restore original')+'</button>'+
      '<button type="button" data-cancel>'+lang('取消','Cancel')+'</button><button type="submit" class="btn primary">'+lang('保存','Save')+'</button></footer></form>';
    document.body.append(d);
    d.addEventListener('close',()=>d.remove(),{once:true});
    const form=d.querySelector('form');
    d.querySelector('[data-cancel]').onclick=()=>d.close();
    d.querySelector('[data-default]').onclick=()=>{
      for(const [k] of fields)form.elements.namedItem(k).value=original[k]||'';
    };
    form.onsubmit=event=>{
      event.preventDefault();
      const failure=d.querySelector('.dialog-error');
      const changes={};
      for (const [k,label] of fields) {
        const value=form.elements.namedItem(k).value.trim();
        if(!value && k!=='guide'){failure.textContent=lang('请填写','Please enter ')+label;return;}
        if(value!==(original[k]||''))changes[k]=value;
      }
      const saved=Object.keys(changes).length?JSON.stringify({type:'expert-text/v1',identity:ref(task,kind,id,language),fields:changes}):'';
      if (saved.length>10000) {failure.textContent=lang('内容过长，请缩短后再保存。','Please shorten this text before saving.');return;}
      const y=button.getBoundingClientRect().top;
      change(task.task,'_notes',note.key,saved,false);
      if (model.state._notes?.[task.task]?.[note.key]!==saved) {
        failure.textContent=lang('未保存，请检查本机存储空间。','Unable to save. Check the browser storage.');return;
      }
      d.close();
      renderSheet(task);
      const next=[...$('sheet').querySelectorAll('[data-rubric-kind]')].find(b=>b.dataset.rubricKind===kind && b.dataset.rubricId===id);
      if(next){next.focus({preventScroll:true});window.scrollBy(0,next.getBoundingClientRect().top-y);}
    };
    d.showModal();form.elements.namedItem('title').focus();
  }
  function csv(task,entry) {
    const gid=entry.rubric?.budget_group || '';
    return ['zh','en'].flatMap(language=>{
      const item=content(task,'item',entry.id,language);
      return [content(task,'stage',gid,language).title,item.title,item.guide,item['0'],item['0.5'],item['1']];
    });
  }
  return {heading,row,zones,toolbar,update,openEditor,csv,calculate};
})();

function renderSheet(task) {
  const sheet=$('sheet');
  if (!sheet)return;
  const available=scoredArms(task), enabled=Boolean(model.expert && model.loaded);
  if (!available.includes(model.selected)) model.selected=available[0];
  const arm=model.selected;
  const criteria=entries(task).filter(e=>!e.removed);
  const ids=Object.keys(task.groups).filter(k=>k!=='PENALTY');
  const penalties=criteria.filter(e=>e.w<0);
  const regular=criteria.filter(e=>!(e.w<0));
  const groups=ids.map(id=>[id,local(task.groups[id].title),regular.filter(e=>e.rubric?.budget_group===id)]);
  groups.push(['extra',lang('其他评分条目','Other criteria'),regular.filter(e=>!ids.includes(e.rubric?.budget_group))]);
  groups.push(['penalties',lang('扣分项','Penalties'),penalties]);
  const penaltyJump=penalties.length
    ? '<button class="review-jump" type="button" data-penalties>'+lang('扣分项（'+penalties.length+'）↓','Penalties ('+penalties.length+') ↓')+'</button>'
    : '<span class="no-penalties">'+lang('本题无扣分项','No penalties for this task')+'</span>';
  function ratingRow(e) { return rubricEdits.row(task,e,arm,enabled); }
  const completed=criteria.filter(e=>currentRating(task.task,arm+':'+e.id)!=null).length;
  const sections=groups.filter(([, ,rows])=>rows.length).map(([id,name,rows])=>{
    const caption = id==='penalties' ? '<p class="penalty-guide">'+lang('按问题严重程度选择。0 未出现，0.5 部分出现，1 完全出现。','Rate defect severity. 0 absent, 0.5 partial, 1 full.')+'</p>' : '';
    return '<section class="review-group" data-group="'+esc(id)+'">'+rubricEdits.heading(task,id,name)+caption+
      rows.map(row=>'<div class="criterion-block">'+criterionEvidence(task,arm,row)+ratingRow(row)+'</div>').join('')+'</section>';
  }).join('');
  const openFiles=[...sheet.querySelectorAll('details[data-file][open]')].map(el=>el.dataset.file);
  sheet.innerHTML='<header class="review-title"><h1>'+esc(task.title || task.task)+'</h1><span class="seg">'+[['zh','中文'],['en','English']].map(([k,label])=>'<button type="button" data-lang="'+k+'" aria-pressed="'+(k===model.rubricLanguage)+'" class="'+(k===model.rubricLanguage?'on':'')+'">'+label+'</button>').join('')+'</span></header>'+
    '<section class="answer-switch">'+scoreTabs(task,available,arm)+'<div class="review-links"><a class="review-jump" href="#/t/'+encodeURIComponent(task.task)+'/rubrics">'+lang('查看逐项评分细则 ↓','View scoring criteria ↓')+'</a>'+penaltyJump+'</div></section>'+
    renderBrief(task)+overview(task,arm)+'<div class="criteria-head"><h2 id="criteria-heading">'+lang('逐项评分细则','Individual rubrics')+'</h2><p>'+
    lang('0 未达到，0.5 部分达到，1 完全达到。各作答共用条目权重。','0 unmet, 0.5 partly met, 1 fully met. Select the number beside an ID to change its weight across submissions.')+'</p>'+
    (enabled ? (arm?'<span id="rating-progress">'+lang('当前作答已评','Rated for this submission')+' '+completed+' / '+criteria.length+'</span>':'') : readOnly?'':'<button class="btn" data-identify>'+lang('填写姓名开始标注','Enter your name to rate')+'</button>')+'</div>'+rubricEdits.zones(task)+rubricEdits.toolbar(task,arm)+sections;
  rubricEdits.update(task,arm,criteria);
  for (const i of openFiles) {const el=sheet.querySelector('details[data-file="'+i+'"]');if(el)el.open=true;}
  bindMotion(sheet, task, arm);
  bindOverview(sheet);
  function record(el,section,key,value) {
    change(task.task,section,key,value,false);
    rubricEdits.update(task,arm,criteria);
    if (!el.isConnected || section==='_weights') return;
    const field=el.closest('fieldset'), current=model.state[section]?.[task.task]?.[key];
    for (const radio of field.querySelectorAll('input')) radio.checked=current!=null && Number(radio.value)===current;
    field.querySelector('.mark-clear').hidden=current==null;
    field.querySelector('small')?.remove();
    if (section==='_anchors') {
      const n=criteria.filter(e=>currentRating(task.task,arm+':'+e.id)!=null).length;
      $('rating-progress').textContent=lang('当前作答已评','Rated for this submission')+' '+n+' / '+criteria.length;
    }
  }
  sheet.onclick=event=>{
    const b=event.target.closest('button');
    if(!b)return;
    if(b.dataset.rubricKind)return rubricEdits.openEditor(task,b);
    if(b.hasAttribute('data-identify'))return askName();
    if(b.hasAttribute('data-penalties')){
      const heading=sheet.querySelector('[data-group="penalties"] h3');
      heading.focus({preventScroll:true});
      heading.scrollIntoView({block:'start'});
      return;
    }
    if(b.dataset.arm){model.selected=b.dataset.arm;renderSheet(task);}
    if(b.dataset.lang){model.rubricLanguage=b.dataset.lang;renderSheet(task);}
    if(b.dataset.attachment!=null){const file=sheet.querySelector('details[data-file="'+Number(b.dataset.attachment)+'"]');if(file){file.open=true;file.scrollIntoView({block:'center'});}}
    if(b.dataset.clear && enabled)record(b,b.dataset.clear,b.dataset.key,null);
  };
  sheet.onchange=event=>{
    const el=event.target;
    if(enabled && el.dataset.section)record(el,el.dataset.section,el.dataset.key,Number(el.value));
  };
}

function renderDiff(task) {
  const main = $('main');
  main.className = 'page';
  const base = new Map([...task.rule, ...task.vlm].map(entry => [entry.id, entry]));
  const edits = model.state._rubrics?.[task.task] || {};
  const rows = entries(task).filter(entry => edits[entry.id]).map(entry => {
    const original = base.get(entry.id);
    if (!entry.removed && original && ['desc','min','pass'].every(field => (entry[field] || '') === (original[field] || ''))) return '';
    const fields = item => item ? `${esc(item.desc)}${item.min ? `<div class="muted">${esc(item.min)}</div>` : ''}${item.pass ? `<div class="muted">${esc(item.pass)}</div>` : ''}` : '—';
    return `<tr><td>${esc(entry.id)}</td><td>${fields(original)}</td><td>${entry.removed ? '已删除' : fields(entry)}</td></tr>`;
  }).join('');
  main.innerHTML = `<div class="page-head"><div><h1>改动对照</h1><p class="lede">${esc(task.title || task.task)}</p></div><a class="btn" href="#/t/${esc(task.task)}">返回记分表</a></div>${rows ? `<div class="mimo-table"><table class="t"><thead><tr><th>条目</th><th>初版</th><th>当前版本</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="empty">还没有改动。</div>'}`;
}

function editEntry(task, entry) {
  const d = document.createElement('dialog');
  d.id = 'entry';
  d.innerHTML = `<form><h2>${entry ? '改写条目 ' + esc(entry.id) : '新增条目'}</h2>
    ${entry ? '' : '<label>类别 <select name="group"><option value="rule">评分规则</option><option value="vlm">视觉条目</option></select></label>'}
    <label>断言<textarea name="desc" maxlength="4000" required>${esc(entry?.desc)}</textarea></label>
    <label>最低可接受<textarea name="min" maxlength="4000">${esc(entry?.min)}</textarea></label>
    <label>通过条件<textarea name="pass" maxlength="4000">${esc(entry?.pass)}</textarea></label>
    <div class="dlg-actions"><button type="button" class="btn" id="cancel-entry">取消</button><button class="btn primary">保存条目</button></div></form>`;
  document.body.append(d);
  d.addEventListener('close', () => d.remove(), {once:true});
  d.querySelector('#cancel-entry').onclick = () => d.close();
  d.querySelector('form').onsubmit = event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = Object.fromEntries(['desc','min','pass'].map(key => [key,form.get(key).trim()]));
    if (!text.desc) return;
    if (!entry) { text.group = form.get('group'); text.w = 0; }
    else Object.assign(text, model.state._rubrics?.[task.task]?.[entry.id]?.group ? {group:entry.group,w:entry.w} : {});
    const id = entry?.id || 'N-' + crypto.randomUUID().slice(0,8);
    change(task.task, '_rubrics', id, text);
    d.close();
  };
  d.showModal();
}

function downloadCSV() {
  const exportArms = arms;
  const exportName = arm => ({U:'作答一', V:'作答二', W:'作答三'})[arm] || classify(arm);
  const rows = [['专家','题目','Rubric','中文条目','English criterion','折算权重','专家所选权重',...exportArms.flatMap(arm=>[exportName(arm)+' 评分档位',exportName(arm)+' 备注']),'已定稿','已删除','阶段名称','子项名称','评分说明','0 档标准','0.5 档标准','1 档标准','Stage','Criterion','Guide','0','0.5','1']];
  for (const task of model.tasks) for (const entry of entries(task)) {
    rows.push([model.expert,task.task,entry.id,entry.desc,entry.rubric?.title?.en || entry.rubric?.description?.en,entry.w,model.state._weights?.[task.task]?.[entry.id],
      ...exportArms.flatMap(arm=>[currentRating(task.task,arm+':'+entry.id),model.state._arm_notes?.[task.task]?.[arm+':'+entry.id]]),
      model.state._final?.[task.task]?'是':'否',entry.removed?'是':'否',...rubricEdits.csv(task,entry)]);
  }
  const csv = '\ufeff' + rows.map(row => row.map(value => {
    const text = String(value ?? '');
    return '"' + (/^[=+\-@\t\r]/.test(text) ? "'" : '') + text.replaceAll('"','""') + '"';
  }).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], {type:'text/csv;charset=utf-8'}));
  const a = document.createElement('a'); a.href = url; a.download = 'assets-v4.3-' + model.expert + '.csv'; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderStats() {
  const main = $('main');
  main.className = 'page';
  main.innerHTML = '<div class="page-head"><div><h1>统计</h1><p class="lede" id="statistics-refresh"></p></div>' +
    '<button class="btn" id="export-csv" hidden>导出我的标注（CSV）</button></div><div id="statistics" class="mimo-empty"></div>';
  const exportButton = $('export-csv');
  exportButton.onclick = async () => {
    const expert = model.expert;
    if (!model.loaded) return message('请等标注读取完成再导出', true);
    exportButton.disabled = true;
    await loadTasks();
    exportButton.disabled = false;
    if (!exportButton.isConnected || model.expert !== expert || !model.loaded) return;
    if (!model.tasks) return message('暂时无法加载导出所需的题目，请重试', true);
    downloadCSV();
  };
  const box = $('statistics');
  const refreshStatus = $('statistics-refresh');
  let request;

  async function refresh() {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    box.className = 'mimo-empty';
    box.textContent = '正在加载…';
    refreshStatus.textContent = '';
    const timeout = setTimeout(() => controller.abort(), 8_000);
    try {
      const {experts, task_count: taskCount} = await api('api/summary', undefined, controller.signal);
      if (request !== controller) return;
      box.className = experts.length ? 'mimo-table' : 'mimo-empty';
      box.innerHTML = experts.length ? `<table class="t"><thead><tr><th>专家</th><th>已定稿</th><th>已打分</th><th>最近保存</th></tr></thead><tbody>
        ${experts.map(row => `<tr><td>${esc(row.expert)}</td><td>${row.finalized || 0} / ${taskCount}</td><td>${row.marked_items} 格</td><td>${esc(row.updated)}</td></tr>`).join('')}</tbody></table>`
        : '还没有专家提交标注。';
      const time = new Date().toLocaleTimeString('zh-CN', {timeZone:'Asia/Shanghai', hour12:false});
      refreshStatus.textContent = `最近更新 ${time}`;
    } catch {
      if (request === controller) box.textContent = '暂时无法读取统计，请重新打开或刷新页面。';
    } finally {
      clearTimeout(timeout);
      if (request === controller) request = undefined;
    }
  }

  function onPageShow(event) {
    if (event.persisted) refresh();
  }

  window.addEventListener('pageshow', onPageShow);
  stopStatistics = () => {
    window.removeEventListener('pageshow', onPageShow);
    request?.abort();
    request = undefined;
  };
  refresh();
}

$('who-btn').onclick = askName;
$('who-cancel').onclick = () => { $('who').close(); };
$('who-clear').onclick = () => setExpert('');
$('who-form').onsubmit = event => {
  event.preventDefault();
  const name = $('who-name').value.trim();
  if (name) setExpert(name);
};
for (const button of document.querySelectorAll('[data-open-guide]')) {
  button.addEventListener('click', () => $('guide').showModal());
}
$('zoom-close').onclick = () => $('zoom').close();
addEventListener('hashchange', render);
addEventListener('beforeunload', event => {
  if (model.pending || model.failed) { event.preventDefault(); event.returnValue = ''; }
});

render();
if (model.expert) setExpert(model.expert);
