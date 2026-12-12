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

const sources = {qwen8:'静态资产', bodyrom:'Body ROM 人物动作', animal:'动物', formal30:'本批盲评'};
const stages = {draft: '未开始', scoring: '标注中', done: '已完成'};
const referenceData = JSON.parse($('annotation-references')?.textContent || '{}');
const rubricFields = ['desc', 'min', 'pass'];
let stopStatistics;
let tasksRequest;
let tasksFailed = false;
const defaultMediaMode = '3d';
const model = {
  tasks: null, byId: {}, expert: localStorage.getItem(rosterKey) || '', source: '', kind: '', taskFilter: '',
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
    if (ExpertPages.routeHash() !== '#/stats') render();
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
  $('sync').textContent = ExpertPages.statusLabel(model.expert) || (text ?? (model.expert ? '已连接' : '只读'));
  $('who-btn').textContent = model.expert ? model.expert + ' · 换人' : '写上名字';
}

function askName() {
  if (model.pending) return message('请等标注保存完成', true);
  $('who-name').value = model.expert;
  $('who-title').textContent = model.expert ? '换一个名字' : '先写上你的名字';
  $('who-cancel').textContent = model.expert ? '不换了' : '先只看看';
  $('who-clear').hidden = !model.expert;
  $('who').showModal();
  $('who-name').select();
}

async function setExpert(expert) {
  model.expert = expert;
  model.state = {};
  model.loaded = !expert;
  model.failed = false;
  if (expert) localStorage.setItem(rosterKey, expert);
  else localStorage.removeItem(rosterKey);
  if ($('who').open) $('who').close();
  if (!expert) return render();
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
  return [...existing, ...added];
}

const anonymousArms = ['U','V','W'];
function sourceMatches(task, source) {
  return !source || (source === 'formal30' ? task.in_review : task.delivery_source === source);
}
function taskUrl(task) {
  const blind = task.delivery_source === 'formal30' || (model.source === 'formal30' && task.in_review);
  return (blind ? 'review30/' : '') + '#/t/' + encodeURIComponent(task.task);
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
  if (task?.delivery_source === 'formal30') {
    location.replace('review30/' + location.hash);
    return;
  }
  const isStats = path === '/stats';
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
    $('main').className = 'mimo-bench';
    $('main').innerHTML = '<section id="stage" class="stage mimo-stage"></section><section id="sheet" class="mimo-sheet" aria-label="记分表"></section>';
    renderStage(task);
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
    sourceMatches(task, model.source) &&
    (!model.kind || model.kind === task.kind) &&
    (!personalized || model.taskFilter !== 'todo' || progress.stage !== 'done') &&
    (!personalized || model.taskFilter !== 'done' || progress.stage === 'done') &&
    (!query || `${task.title || ''} ${task.task}`.toLowerCase().includes(query))
  );
  return rows.map(({task, progress}) => {
    const thumb = mainImage(task);
    return `<tr class="link" data-task="${esc(task.task)}"><td><div class="tcell">${thumb ? `<img class="thumb" data-media="${esc(thumb.data)}" alt="" loading="lazy">` : ''}
      <div><a class="mimo-link" href="${esc(taskUrl(task))}">${esc(task.title || task.task)}</a><div class="tid">${esc(task.task)} · ${task.kind === 'dynamic' ? '动态' : '静态'}</div></div></div></td>
      <td>${esc(task.cat)}</td><td>${sourceBadge(task)}</td>
      <td>${personalized ? `<span class="pill ${progress.stage === 'done' ? 'final' : 'draft'}">${stages[progress.stage]}</span>` : '—'}</td>
      <td>${progress.n} 条</td><td class="mimo-progress">${personalized ? `<span>${progress.completed} / ${progress.total}</span><progress max="${Math.max(1, progress.total)}" value="${progress.completed}"></progress>` : `${progress.total} 格`}</td></tr>`;
  }).join('') || '<tr><td colspan="6" class="mimo-empty">没有匹配的题目</td></tr>';
}

function sourceBadge(task) {
  const label = sources[task.delivery_source] || '来源待确认';
  return `<span class="pill ${task.delivery_source === 'first_100' ? 'you' : ''}">${esc(label)}</span>`;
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
  const sourceOptions = Object.entries(sources).map(([id, label]) => {
    const count = model.tasks.filter(task => sourceMatches(task, id)).length;
    return `<option value="${id}" ${id === model.source ? 'selected' : ''}>${label}（${count}）</option>`;
  }).join('');
  main.innerHTML = `<div class="page-head"><div><h1>全部题目 · ${model.tasks.length} 道</h1>
    <p class="lede">选择题目查看参考图、模型作答和逐项评分细则。</p></div></div>
    <div class="totals"><div class="total"><div class="who">${personalized ? '我的标注进度' : '当前批次'}</div>
      <div class="num"><b>${personalized ? `${completed}/${total} 格` : `${model.tasks.length} 道题`}</b>
        ${personalized && next ? `<a class="btn primary mimo-resume" href="${esc(taskUrl(next))}">继续标注</a>` : ''}</div>
      ${personalized ? `<div class="bar"><i style="width:${total ? 100 * completed / total : 0}%"></i></div>` : ''}
      <div class="muted">${personalized ? `已完成 ${done} / ${model.tasks.length} 道题 · ` : ''}一格 = 一条评分条目 × 一个模型</div></div></div>
    <div class="mimo-tools"><select id="category" aria-label="分类"><option value="">全部分类</option>${categories.map(c =>
      `<option value="${esc(c)}" ${c === model.category ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>
    <select id="delivery-source" aria-label="交付来源"><option value="">全部来源</option>${sourceOptions}</select>
    <select id="task-kind" aria-label="素材类型">${[['','全部类型'], ['static','静态题'], ['dynamic','动态题']].map(([id,label]) =>
      `<option value="${id}" ${id === model.kind ? 'selected' : ''}>${label}</option>`).join('')}</select>
    ${personalized ? `<select id="task-filter" aria-label="我的完成状态">${[['','全部进度'], ['todo','待完成'], ['done','已完成']].map(([id,label]) =>
      `<option value="${id}" ${id === model.taskFilter ? 'selected' : ''}>${label}</option>`).join('')}</select>` : ''}
    <input id="search" type="search" placeholder="搜索题目" aria-label="搜索题目" value="${esc(model.search)}"></div>
    <div class="mimo-table"><table class="t"><thead><tr><th>题目</th><th>分类</th><th>交付来源</th><th>进行到</th><th>条目</th><th>${personalized ? '我的标注进度' : '标注格数'}</th></tr></thead><tbody id="task-list">${homeRows(tasks, personalized)}</tbody></table></div>`;
  for (const [id, key] of [['category','category'], ['delivery-source','source'], ['task-kind','kind'], ['task-filter','taskFilter'], ['search','search']]) {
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

function renderPrompt(task) {
  return codeReferences(esc(model.rubricLanguage === 'en' ? task.brief_en : task.ref).replace(/!?\[([^\]\n]+)\]\(inputs\/(references|attachments)\/([\w./-]+)\)|\*\*([^*\n]+)\*\*/g,
    (_, label, kind, filename, strong) => {
      if (strong) return `<strong>${strong}</strong>`;
      if (kind === 'attachments') return label;
      const reference = task.prompt_references?.[filename];
      if (filename.endsWith('.mp4')) {
        const video = reference || task.evidence.reference;
        return video ? `<a href="${esc(ExpertPages.viewer(video))}" target="_blank" rel="noopener" title="${filename}">${label}</a>` : label;
      }
      return reference || mainImage(task) ? `<button type="button" class="linkish" data-action="reference" data-reference="${filename}" title="${filename}">${label}</button>` : label;
    }),task);
}

function codeReferences(html, task) {
  return html.replace(/`(?:inputs\/)?references\/([\w./-]+)`/g,(all,file) => {
    const url=task.prompt_references?.[file];
    return url ? `<a href="${esc(ExpertPages.viewer(url))}" target="_blank" rel="noopener">${esc(file)}</a>` : all;
  });
}
function attachmentText(task, a) {
  const copy = model.rubricLanguage === 'zh' ? a.zh || a.text : a.text;
  return codeReferences(esc(copy).replace(/\[([^\]\n]+)\]\((?:\.\.|inputs)\/references\/([\w.\/-]+)\)/g, (all,label,file) => {
    const url = task.prompt_references?.[file];
    return url ? `<a href="${esc(ExpertPages.viewer(url))}" target="_blank" rel="noopener">${label}</a>` : label;
  }),task);
}

function scoredArms(task) {
  return Object.keys(task.answer_scores || {});
}

function modelScore(task, arm) {
  const labels = {sol: 'Sol 主裁', terra: 'Terra 补充裁判', score: '评分'};
  const values = task.answer_scores?.[arm];
  if (!values) return '';
  return `<div class="answer-score" data-score-for="${esc(arm)}">${Object.entries(values).map(([judge, value]) =>
    `<span>${lang(labels[judge], {sol:'Sol',terra:'Terra',score:'Score'}[judge])} <strong>${value.toFixed(2)} / 100</strong></span>`).join('')}</div>`;
}

function galleryCard(task, arm) {
  const reference = arm === 'reference';
  const label = reference ? lang('参考', 'Reference') : classify(arm);
  const images = task.gallery?.[arm] || [];
  const cover = task.gallery_covers?.[arm] ? {url:task.gallery_covers[arm],name:{zh:'整体视图',en:'Overall view'}} : images[0];
  const media = cover ? `<button type="button" class="gallery-cover" data-gallery="${esc(arm)}"
    aria-label="${esc(label)} · ${lang('查看五视图','Open five views')}"><img data-media="${esc(cover.url)}" alt="${esc(label)} · ${esc(local(cover.name))}"><span>${lang('查看五视图','Five views')} ↗</span></button>` :
    `<p class="no-delivery">${task.status?.[arm] === 'textures' ? lang('仅交付纹理','Textures only') : lang('未交付可展示画面','No visual submission')}</p>`;
  return `<figure class="gallery-card">${media}<figcaption><b>${esc(label)}</b></figcaption>${modelScore(task,arm)}</figure>`;
}

function showGallery(task, arm) {
  const images = task.gallery[arm];
  const dialog = $('five-views');
  const name = arm === 'reference' ? lang('参考','Reference') : classify(arm);
  dialog.querySelector('h2').textContent = name + ' · ' + lang('五视图','Five views');
  dialog.querySelector('.view-grid').innerHTML = images.map(img =>
    `<figure><a href="${esc(ExpertPages.viewer(img.url))}" target="_blank" rel="noopener" aria-label="${esc(local(img.name))}"><img data-media="${esc(img.url)}" alt="${esc(local(img.name))}"></a>
       <figcaption>${esc(local(img.name))}</figcaption></figure>`).join('');
  const video = task.views.find(v => v.kind === 'video')?.[arm === 'reference' ? 'ref' : arm];
  const motion = dialog.querySelector('.gallery-motion');
  motion.innerHTML = video ? `<details><summary>${lang('交付动作视频','Submitted video')}</summary><video data-media="${esc(video)}" controls playsinline preload="none"></video></details>` : '';
  dialog.showModal();
}

function renderStage(task) {
  const available = scoredArms(task);
  if (!available.includes(model.selected)) model.selected = available[0] || '';
  const container = $('stage');
  container.innerHTML = `<h2>${lang('参考与作答','Reference and submissions')}</h2><div class="gallery-cards">
    ${galleryCard(task,'reference')}${available.map(arm=>galleryCard(task,arm)).join('')}</div>`;
  container.onclick = event => {
    const button = event.target.closest('[data-gallery]');
    if (button) showGallery(task,button.dataset.gallery);
  };
}

function condition(label, value) {
  if (Array.isArray(value)) {
    return value.length ? `<div class="condition">${label}<ul>${value.map(line => `<li>${esc(line)}</li>`).join('')}</ul></div>` : '';
  }
  return value ? `<div class="condition">${label}：${esc(value)}</div>` : '';
}

const lang = (zh, en) => model.rubricLanguage === 'en' ? en : zh;
const local = text => text?.[model.rubricLanguage] ?? '';
const num = value => Number.isFinite(value) ? Number(value.toFixed(6)).toString() : '';
const viewNames = {front:'正面',side:'侧面',top:'顶部',close:'近景',preview:'整体预览',native:'原生工程',rear:'背面',reverse:'反向',underside:'底部',delivery_hero:'交付主视图',power_detail:'电源细节',rear_detail:'后部细节'};
const viewName = id => model.rubricLanguage === 'zh' && viewNames[id] ? viewNames[id] + ' (' + id + ')' : id;

function referenceNotes(task) {
  if (task.delivery_source === 'animal') {
    const groups = Object.values(task.groups).map(g => `<p><b>${esc(local(g.title))}</b>　${esc(local(g.reason))}</p>`).join('');
    const maps=(task.region_maps||[]).map(m=>`<a href="${esc(ExpertPages.viewer(m.url))}" target="_blank" rel="noopener">${esc(local(m.name))}</a>`).join(' · ');
    return `<details class="q-spec"><summary>${lang('评分维度与参考区域','Scoring dimensions and reference regions')}</summary>${groups}${maps}</details>`;
  }
  const rules = lang(
    '满分 100。主体细节占 96 分，整体陈列与接合占 3 分，原生工程可编辑性占 1 分。二值细节项有实质偏差时记 0。某类别未完全达标的可判基础项超过 40% 时，已得分乘以「完全达标项数 ÷ 可判基础项数 ÷ 60%」；否则保留全部已得分。一半达标保留 5/6，四分之一达标保留 5/12。独立负项命中时从分子扣除折算权重，同一缺陷不重复扣分。可判的正权非加分项计入分母。总分为 100 × 最终分子 ÷ 可判分母，范围 0–100，触发显式门槛时归零。原报告三轮分别投票，数值取中位数；有一轮弃权而另一对相同时保留该值，其他未确定项退出分子与分母。三轮均须返回，数值判词覆盖率至少 60%。',
    'The scale totals 100 points: 96 for subject detail, 3 for overall presentation and assembly, and 1 for native-project editability. A material discrepancy scores 0 on a binary detail check. If more than 40% of assessable base items in a category fall short of full credit, multiply earned credit by the fully satisfied fraction divided by 60%. Otherwise retain all earned credit. One half fully satisfied retains 5/6; one quarter retains 5/12. Independent penalties deduct their allocated weight from the numerator when triggered. Do not count the same defect twice. Assessable positive, non-bonus items form the denominator. The final score is 100 times the final numerator divided by the assessable denominator, clamped to 0–100. An explicit hurdle resets it to zero when triggered. The source report takes the median of three independent votes. With one abstention and two equal votes, that common value stands. Other indeterminate items leave both numerator and denominator. All rounds must return and numeric verdicts must cover at least 60%.'
  );
  const budgetKeys=task.kind==='dynamic'?['source_weight','budget']:['source_weight','commission_budget','base_tiers','budget'];
  const table = Object.entries(task.groups).map(([id,g])=>`<tr><td>${esc(id)} · ${esc(local(g.title))}</td>${budgetKeys.map(k=>`<td title="${esc(g[k])}">${num(g[k])}</td>`).join('')}</tr>`).join('');
  const req = task.non_scoring.map(r=>`<li>${esc(r.id)} · ${esc(local(r.title))} ${esc((r.source_ids||[]).join(', '))}</li>`).join('');
  const regions = task.regions.map(r=>`<li><b>${esc(r.id)} · ${esc(local(r.name))}</b>　${esc(viewName(r.view))}　${esc(r.rect.join(', '))}　${esc(r.criteria.join(', '))}　${esc(r.reference)}</li>`).join('');
  return `<details class="q-spec"><summary>${lang('计分规则、类别权重与交付要求','Scoring rules, category budgets and delivery requirements')}</summary><p>${esc(task.kind==='dynamic' ? rules.replace('整体陈列与接合','整体呈现').replace('overall presentation and assembly','overall presentation') : rules)} ${task.local_points?lang('其中人物局部细节占 '+task.local_points+' 分。','Local character details carry '+task.local_points+' points.') : ''}</p><div class="mimo-table"><table class="t"><thead><tr>${(task.kind==='dynamic'?lang(['类别','源权重','折算预算'],['Category','Source weight','Effective budget']):lang(['类别','源权重','委托预算','基础档位合计','折算预算'],['Category','Source weight','Commission budget','Base tiers','Effective budget'])).map(k=>`<th>${k}</th>`).join('')}</tr></thead><tbody>${table}</tbody></table></div><h4>${lang('局部参考区域（视图、归一化坐标、类别、参考图）','Reference crops (view, normalized coordinates, categories, reference image)')}</h4><ul>${regions}</ul>${req?`<h4>${lang('不单独计分的交付要求','Delivery requirements without separate points')}</h4><ul>${req}</ul>`:''}</details>`;
}

function rubricCopy(r) {
  return `<p class="original-weight">${lang('原始权重','Original weight')} <b>${esc(r.weight)}</b> ${lang('分','points')}</p>`;
}

function nativeCard(task,entry,arm,enabled) {
  const key = arm+':'+entry.id, value = currentRating(task.task,key);
  const name = task.task+':'+key, choices = [0,0.5,1];
  const note = model.state._arm_notes?.[task.task]?.[key] || '';
  const descriptions = entry.w < 0
    ? lang(['未出现','部分出现','完全出现'],['Absent','Partly present','Fully present'])
    : lang(['未达到','部分达到','完全达到'],['Not met','Partially met','Fully met']);
  const old = value != null && !choices.includes(value);
  return `<fieldset class="quick-mark"><legend>${esc(classify(arm))}</legend><div class="grade-choices">${choices.map((v,i)=>{
    const hint = v===0.5 && entry.rubric?.expert_copy?.half ? local(entry.rubric.expert_copy.half) : descriptions[i];
    return `<label title="${esc(hint)}"><input type="radio" name="${esc(name)}" data-anchor-key="${esc(key)}" value="${v}" aria-label="${esc(classify(arm)+' · '+entry.id+' · '+v+' · '+descriptions[i])}" ${value===v?'checked':''} ${enabled?'':'disabled'}><span>${v}</span></label>`;
  }).join('')}</div>${old?`<small>${lang('已存评分','Saved rating')} ${esc(typeof value==='number'?value:lang('无法判断','Unjudgeable'))}</small>`:''}
  ${value!=null&&enabled?`<button type="button" class="mark-clear" data-action="clear-mark" data-mark-key="${esc(key)}">${lang('清除','Clear')}</button>`:''}
  ${note ? `<small class="saved-note">${esc(note)}</small>` : ''}</fieldset>`;
}

function renderSheet(task) {
  const sheet = $('sheet');
  if (!sheet) return;
  const enabled = Boolean(model.expert && model.loaded);
  const criteria = entries(task).filter(entry => !entry.removed);
  const progress = taskProgress(task);
  function row(entry) {
    const rule = entry.rubric;
    const copy = rule?.expert_copy;
    const edit = model.state._rubrics?.[task.task]?.[entry.id];
    const title = edit?.desc || local(copy?.title || rule?.title) || entry.desc;
    const detail = local(copy?.guide || rule?.description);
    const half = local(copy?.half);
    const trigger = entry.w < 0 ? local(rule?.anchors?.['1']) : '';
    const specificTrigger = trigger && !/两个可辨观察|两个可辨识|two discernible observations/i.test(trigger);
    const marks = scoredArms(task).map(arm => nativeCard(task,entry,arm,enabled)).join('');
    return `<article class="mimo-row" data-criterion="${esc(entry.id)}"><div><b>${esc(entry.id)}</b></div>
      <div class="q-copy"><strong>${esc(title)}</strong>${detail && detail!==title ? `<p>${esc(detail)}</p>` : ''}
      ${specificTrigger && trigger!==detail && trigger!==title ? `<p>${esc(trigger)}</p>` : ''}
      ${half ? `<p class="half-guide"><b>0.5</b>　${esc(half)}</p>` : ''}
      ${entry.min?condition(lang('专家补充条件','Expert condition'),entry.min):''}${entry.pass?condition(lang('专家补充说明','Expert note'),entry.pass):''}
      ${rule ? rubricCopy(rule) : ''}</div><div class="mimo-ratings quick-marks">${marks}</div></article>`;
  }
  const groups = Object.entries(task.groups).map(([id,g]) => [local(g.title),criteria.filter(e=>e.rubric?.budget_group===id && e.w>=0)]);
  groups.push([lang('独立扣分项','Independent penalties'),criteria.filter(e=>e.w<0)],
    [lang('专家补充条目','Expert criteria'),criteria.filter(e=>e.added && e.w>=0)]);
  const sections = groups.filter(([,rows])=>rows.length).map(([name,rows])=>
    `<section><h3>${esc(name)}</h3>${rows.map(row).join('')}</section>`).join('');
  sheet.innerHTML = `<h1>${esc(task.title || task.task)}</h1><div class="mimo-rubric-language">
    <a class="btn small" data-action="jump-rubrics" href="#/t/${encodeURIComponent(task.task)}/rubrics">${lang('查看逐项评分细则','View scoring criteria')}</a>
    <span class="seg" role="group" aria-label="语言">${[['zh','中文'],['en','English']].map(([id,t])=>
       `<button type="button" data-action="rubric-language" data-id="${id}" class="${id===model.rubricLanguage?'on':''}" aria-pressed="${id===model.rubricLanguage}">${t}</button>`).join('')}</span></div>
    <section class="expert-brief"><h2>${lang('题面','Task brief')}</h2><div class="mimo-prompt">${renderPrompt(task)}</div></section>
    <h2 id="criteria-heading">${lang('逐项评分细则','Individual rubrics')}</h2>
    <p class="score-instruction">${lang('逐项选择：0 未达到，0.5 部分达到，1 完全达到。扣分项按问题的严重程度选择。无法判断时可以留空。','Choose 0 for unmet, 0.5 for partially met, or 1 for fully met. For penalties, rate the severity of the defect. Leave a criterion blank if you cannot judge it.')}</p>
    <p class="score-instruction">${enabled ? `<span id="rating-progress">${lang('已标注','Rated')} ${progress.completed} / ${progress.total}</span>` :
      `<button class="btn" data-action="identify">${lang('填写姓名开始标注','Enter your name to rate')}</button>`}</p>
    <div class="mimo-criteria">${sections}</div>`;
  sheet.onchange = event => {
    const el=event.target;
    if (enabled && el.dataset.anchorKey) change(task.task,'_anchors',el.dataset.anchorKey,Number(el.value));
  };
  sheet.onclick = event => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const {action,id}=button.dataset;
    if (action==='identify') return askName();
    if (action==='clear-mark' && enabled) return change(task.task,'_anchors',button.dataset.markKey,null);
    if (action==='jump-rubrics') { if (ExpertPages.routeHash()===button.hash.split('?')[0]){event.preventDefault();$('criteria-heading').scrollIntoView();}return; }
    if (action==='rubric-language') {
      model.rubricLanguage=id;localStorage.setItem('mimo-rubric-language',id);
      renderStage(task);renderSheet(task);return;
    }
    if (action==='reference') {
      $('zoom-image').dataset.media=task.prompt_references?.[button.dataset.reference] || mainImage(task).data;
      $('zoom').showModal();
    }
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
  const exportArms = [...arms, ...anonymousArms];
  const exportName = arm => ({U:'作答一', V:'作答二', W:'作答三'})[arm] || classify(arm);
  const rows = [['专家','题目','Rubric','中文条目','English criterion','折算权重',...exportArms.flatMap(arm=>[exportName(arm)+' 评分档位',exportName(arm)+' 备注']),'已定稿','已删除']];
  for (const task of model.tasks) for (const entry of entries(task)) {
    rows.push([model.expert,task.task,entry.id,entry.desc,entry.rubric?.title?.en || entry.rubric?.description?.en,entry.w,
      ...exportArms.flatMap(arm=>[currentRating(task.task,arm+':'+entry.id),model.state._arm_notes?.[task.task]?.[arm+':'+entry.id]]),
      model.state._final?.[task.task]?'是':'否',entry.removed?'是':'否']);
  }
  const csv = '\ufeff' + rows.map(row => row.map(value => {
    const text = String(value ?? '');
    return '"' + (/^[=+\-@\t\r]/.test(text) ? "'" : '') + text.replaceAll('"','""') + '"';
  }).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], {type:'text/csv;charset=utf-8'}));
  const a = document.createElement('a'); a.href = url; a.download = 'assets-14-' + model.expert + '.csv'; a.click();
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
$('who-cancel').onclick = () => { sessionStorage.setItem('expert-pages.browse','1'); $('who').close(); };
$('who-clear').onclick = () => setExpert('');
$('who-form').onsubmit = event => {
  event.preventDefault();
  const name = $('who-name').value.trim();
  if (name) setExpert(name);
};
for (const button of document.querySelectorAll('[data-open-guide]')) {
  button.addEventListener('click', () => $('guide').showModal());
}
$('five-close').onclick = () => $('five-views').close();
$('five-views').addEventListener('close',()=>{ $('five-views').querySelector('.gallery-motion').replaceChildren(); });
$('five-views').addEventListener('click',e=>{if(e.target===$('five-views')) {const r=e.target.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)e.target.close();}});
$('zoom-close').onclick = () => $('zoom').close();
addEventListener('hashchange', render);
addEventListener('beforeunload', event => {
  if (model.pending || model.failed) { event.preventDefault(); event.returnValue = ''; }
});

render();
if (model.expert) setExpert(model.expert);
else if (ExpertPages.routeHash() !== '#/stats' && !$('guide')?.open && !sessionStorage.getItem('expert-pages.browse')) askName();
