'use strict';
(() => {
  const loader = document.currentScript;
  const root = new URL('.', loader.src);
  const view = loader.dataset.view || '';
  const catalogId = loader.dataset.catalog;
  const publicCatalog = loader.dataset.reader;
  const storagePrefix = 'expert-pages.v1.' + root.pathname + '.';
  const mime = {jpg:'image/jpeg', png:'image/png', webp:'image/webp', mp4:'video/mp4'};
  const routes = {'procurement-v2.6-qwen-detail':'', 'formal30-v26':'review30/'};
  const isAsset = loader.dataset.viewer === 'true';
  const initial = location.hash.slice(1);
  const params = new URLSearchParams(initial.startsWith('/') ? initial.split('?')[1] || '' : initial);
  let code = params.get('key') || '';
  let key, catalog, activeSync, wasOffline = false, syncNotice = '';
  const text = new TextEncoder();
  const digestFormat = /^[a-f0-9]{40}\.(?:json\.gz|jpg|webp|png|mp4)$/;
  const routeHash = () => location.hash.startsWith('#/') ? location.hash.split('?')[0] : '#/';
  function withKey(hash) {
    return hash + '?key=' + encodeURIComponent(code);
  }
  function keepRoute() {
    if (!isAsset) history.replaceState(null, '', withKey(routeHash()));
  }
  function viewer(id) {
    return new URL('asset.html#' + new URLSearchParams({file:id,key:code}), root).href;
  }
  async function openFile(id) {
    if (!digestFormat.test(id)) throw Error('无效的展示文件');
    const url = new URL('vault/' + id.split('.')[0] + '.bin', root);
    const response = await fetch(url, {referrerPolicy:'no-referrer'});
    if (!response.ok) throw Error('展示文件暂时无法加载');
    const bytes = new Uint8Array(await response.arrayBuffer());
    return crypto.subtle.decrypt({name:'AES-GCM', iv:bytes.subarray(0,12), additionalData:text.encode(id)}, key, bytes.subarray(12));
  }
  async function asBlob(id) {
    const bytes = await openFile(id);
    return URL.createObjectURL(new Blob([bytes], {type:mime[id.split('.').pop()]}));
  }
  // Fetch a picture only when needed. Multiple elements showing the same image share one Blob.
  const media = new Map();
  const bound = new WeakMap();
  function unbind(el) {
    const entry = bound.get(el);
    if (!entry) return;
    bound.delete(el);
    if (--entry.users === 0) {
      media.delete(entry.id);
      entry.blob.then(url => URL.revokeObjectURL(url), () => {});
    }
  }
  async function bind(el) {
    const id = el.dataset.media;
    if (!id || bound.get(el)?.id === id) return;
    unbind(el);
    const entry = media.get(id) || {id, users:0, blob:asBlob(id)};
    media.set(id,entry); bound.set(el,entry); entry.users++;
    try {
      const url = await entry.blob;
      if (bound.get(el) === entry) el.src = url;
    } catch {
      if (bound.get(el) === entry) {
        unbind(el);
        el.title = '展示文件加载失败，请刷新重试';
      }
    }
  }
  const visibility = new IntersectionObserver(rows => {
    for (const {target,isIntersecting} of rows) if (isIntersecting) {
      visibility.unobserve(target); bind(target);
    }
  }, {rootMargin:'300px'});
  function visit(node, callback) {
    if (node.nodeType !== 1) return;
    if (node.matches('[data-media]')) callback(node);
    node.querySelectorAll('[data-media]').forEach(callback);
  }
  function observeMedia() {
    new MutationObserver(rows => {
      for (const row of rows) {
        if (row.type === 'attributes') { unbind(row.target); visibility.observe(row.target); continue; }
        row.removedNodes.forEach(node => visit(node, el => { if (!el.isConnected) {visibility.unobserve(el); unbind(el);} }));
        row.addedNodes.forEach(node => visit(node, el => {
          if (el.matches('.view-grid img')) bind(el);
          else visibility.observe(el);
        }));
      }
    }).observe(document.body, {subtree:true,childList:true,attributes:true,attributeFilter:['data-media']});
  }
  const legacyPendingPrefix = storagePrefix + 'update.';
  const editPrefix = storagePrefix + 'zones42.';
  const pendingPrefix = editPrefix + 'update.';
  const stateSlot = expert => editPrefix + 'state.' + view + '.' + expert;
  const readCache = expert => JSON.parse(localStorage.getItem(stateSlot(expert)) ||
    localStorage.getItem(storagePrefix+'state.'+view+'.'+expert) || '{}');
  function queued(prefix=pendingPrefix) {
    return Object.keys(localStorage).filter(k => k.startsWith(prefix)).sort()
      .map(k => [k,JSON.parse(localStorage.getItem(k))]).filter(([,b]) => b);
  }
  const needsSync = () => queued().length || queued(legacyPendingPrefix).length;
  function patch(state, change) {
    const section = state[change.section] ||= {};
    if (change.key === null) section[change.task] = change.value;
    else (section[change.task] ||= {})[change.key] = change.value;
  }
  async function request(url, body, signal) {
    const timer = new AbortController();
    const abort = () => timer.abort();
    if (signal?.aborted) abort();
    signal?.addEventListener('abort',abort,{once:true});
    const timeout = setTimeout(abort, 9000);
    try {
      const options = {signal:timer.signal,cache:'no-store',referrerPolicy:'no-referrer',credentials:'omit'};
      if (body !== undefined) Object.assign(options, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      const response = await fetch(url,options);
      if (!response.ok) {
        const error = Error((await response.json().catch(()=>({}))).error || '服务器暂时无法响应');
        error.status = response.status;
        throw error;
      }
      const data = await response.json();
      if (data.ok === false) throw Error(data.error || '服务器未保存');
      return data;
    } finally {
      clearTimeout(timeout); signal?.removeEventListener('abort',abort);
    }
  }
  async function api(path, body, signal) {
    if (path === 'api/tasks') return catalog;
    if (!path.startsWith('api/state?')) return request(catalog.apiRoot+view+path,body,signal);
    const read = () => loadState(path,signal);
    return navigator.locks ? navigator.locks.request(storagePrefix+'sync',read) : read();
  }
  async function loadState(path,signal) {
    const expert = new URLSearchParams(path.split('?')[1]).get('expert');
    let state;
    try {
      const result = await request(catalog.apiRoot+view+path,undefined,signal);
      state = result.state;
      try { localStorage.setItem(stateSlot(expert),JSON.stringify(state)); } catch {}
      wasOffline = false;
    } catch (error) {
      if (error.status && error.status < 500) throw error;
      state = readCache(expert);
      wasOffline = true;
    }
    for (const [,b] of [...queued(legacyPendingPrefix), ...queued()]) if (b.expert === expert && b.batch === catalog.batch) patch(state,b);
    return {state:decodeMarks(state)};
  }
  // Store v4.3 marks in the existing per-arm annotation fields. The server
  // handles blind slot projection for _arm_notes in both applications.
  const namespace=task=>'zones43';
  function markKey(section,task,id) {
    let h=2166136261;
    for(const c of [namespace(task),section,task,id].join('/'))h=Math.imul(h^c.charCodeAt(0),16777619);
    return 'N-'+(h>>>0).toString(16).padStart(8,'0');
  }
  function toWire(body) {
    const {section,key,task,value}=body;
    if(!['_anchors','_weights'].includes(section))return body;
    const rating=section==='_anchors',id=rating?key.slice(2):key,arm=rating?key.slice(0,2):'';
    return {...body,section:rating?'_arm_notes':'_notes',key:arm+markKey(section,task,id),
      value:JSON.stringify({type:namespace(task),id,section,value})};
  }
  function decodeMarks(state) {
    const fresh={_expert:state._expert,_notes:state._notes||{},_anchors:{},_weights:{},_rubrics:{},_arm_notes:{},_final:{}};
    for(const channel of ['_notes','_arm_notes']){
      const arm=channel==='_arm_notes',section=arm?'_anchors':'_weights';
      for(const [task,fields] of Object.entries(state[channel]||{})){
        for(const [key,text] of Object.entries(fields||{})){
          if(!catalog.items.some(t=>t.task===task)||typeof text!=='string'||!text.includes(namespace(task)))continue;
          try{
            const obj=JSON.parse(text),prefix=arm?key.slice(0,2):'';
            if(obj.type!==namespace(task)||obj.section!==section||key!==prefix+markKey(section,task,obj.id))continue;
            if(!(arm?[0,0.5,1,null]:[3,7,10,null]).includes(obj.value))continue;
            (fresh[section][task] ||= {})[prefix+obj.id]=obj.value;
          }catch{}
        }
      }
    }
    return fresh;
  }
  function save(body) {
    if(!body.expert?.trim() || !catalog.items.some(t=>t.task===body.task)) throw Error('请填写姓名后再评审本批题目');
    body=toWire(body);
    if (body.batch !== catalog.batch) throw Error('评分批次不匹配');
    // Separate storage keys keep edits from other tabs or experts intact.
    const label = pendingPrefix + Date.now().toString().padStart(15,'0') + '.' + sequence().toString().padStart(8,'0') + '.' + crypto.randomUUID();
    localStorage.setItem(label,JSON.stringify(body));
  }
  let seq = 0;
  function sequence() { return ++seq; }
  function statusLabel(expert) {
    if (!expert) return '';
    if (queued().some(([,b]) => b.expert === expert)) return syncNotice || '本机已保存，等待同步';
    return wasOffline ? '同步服务未连接，显示本机记录' : '';
  }
  function notify() { dispatchEvent(new Event('expert-pages-sync')); }
  function flush() {
    if (activeSync || !catalog) return activeSync;
    async function run() {
      syncNotice = '';
      // Re-read under the lock so an acknowledged change cannot be replayed after a newer one.
      // Keep the existing shared Web Lock and wire payloads. A rejected
      // legacy update stays in its original queue without blocking this page.
      for (const prefix of [pendingPrefix,legacyPendingPrefix]) {
      for (const [slot,b] of queued(prefix)) {
        if (prefix===legacyPendingPrefix && queued().length) break;
        try {
          if (!Object.hasOwn(routes,b.batch)) throw Error('未知评分批次');
          await request(catalog.apiRoot+routes[b.batch]+'api/update',b);
          const cacheKey = (prefix===pendingPrefix ? editPrefix : storagePrefix)+'state.'+routes[b.batch]+'.'+b.expert;
          try {
            const state = JSON.parse(localStorage.getItem(cacheKey) || '{}');
            patch(state,b); localStorage.setItem(cacheKey,JSON.stringify(state));
          } catch {}
          localStorage.removeItem(slot);
        } catch (error) {
          if (prefix===pendingPrefix) syncNotice = error.status && error.status < 500 ? '本机已保存，同步失败：'+error.message : '本机已保存，等待同步';
          break;
        }
      }
      if (syncNotice) break;
      }
    }
    const work = navigator.locks ? navigator.locks.request(storagePrefix+'sync',run) : run();
    activeSync = work.finally(() => {
      activeSync=null; notify();
      if (!syncNotice && queued().length) setTimeout(flush,0);
    });
    return activeSync;
  }
  function retry() {
    if (needsSync()) flush();
    if (wasOffline && !document.hidden) dispatchEvent(new Event('expert-pages-reconnect'));
  }

  async function unlock(value) {
    code=value.trim();
    if (!/^[a-f\d]{32}$/i.test(code)) throw Error('邀请链接不完整');
    if (!crypto.subtle) throw Error('请使用支持 HTTPS 的最新版浏览器');
    const digest = await crypto.subtle.digest('SHA-256',text.encode('expert-annotation/v1:'+code));
    key = await crypto.subtle.importKey('raw',digest,'AES-GCM',false,['decrypt']);
    if (isAsset) {
      const id=params.get('file') || '';
      if (!Object.hasOwn(mime,id.split('.').pop())) throw Error('媒体链接无效');
      const blob=await asBlob(id);
      const player=document.createElement(id.endsWith('.mp4')?'video':'img');
      player.alt='完整展示图'; player.controls=true; player.playsInline=true;
      player.src=blob; document.body.replaceChildren(player);
      return;
    }
    const compressed = await openFile(catalogId);
    const decoded = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
    catalog = await new Response(decoded).json();
    // A new visit without an invitation always opens the public view.
    keepRoute();
    window.addEventListener('hashchange',keepRoute);
    // Preserve the invitation when a task is opened in a new tab or copied from its link.
    for (const eventName of ['pointerdown','focusin','contextmenu']) document.addEventListener(eventName,event => {
      const link=event.target.closest('a[href]');
      if (link?.origin===location.origin && link.pathname.startsWith(root.pathname) && link.hash.startsWith('#/') && !link.hash.includes('?key=')) link.hash=withKey(link.hash);
    });
    observeMedia();
    window.ExpertPages={api,save,flush,viewer,routeHash,statusLabel,invite:withKey};
    const app = document.createElement('script');
    app.src = new URL(loader.dataset.app || 'app.js',location.href).href;
    document.body.append(app);
    addEventListener('online',retry);
    addEventListener('storage',e=>{if (e.key?.startsWith(pendingPrefix)) notify();});
    setInterval(retry,30000);
    if (needsSync()) flush();
  }

  function failure(message) {
    const main=document.getElementById('main') || document.body;
    main.replaceChildren(document.createTextNode(message+' '));
    const link=document.createElement('a');
    link.href=new URL(view || './',root).href;
    link.textContent='打开只读页面';
    main.append(link);
  }
  async function readPublicCatalog() {
    // The viewer never opens the private archive or starts the annotation queue.
    const publicUrl=id=>{
      if (!/^[0-9a-f]{40}\.(?:jpg|png|webp|mp4|json\.gz)$/.test(id)) throw Error('无效的展示文件');
      return new URL('reader/'+id,root).href;
    };
    for (const id of ['who-btn','nav-stats']) document.getElementById(id).style.display='none';
    document.getElementById('sync').textContent='只读';
    const res=await fetch(publicUrl(publicCatalog),{credentials:'omit',referrerPolicy:'no-referrer'});
    if (!res.ok) throw Error('无法加载题目');
    const bytes=new Uint8Array(await res.arrayBuffer());
    const stream=new Blob([bytes]).stream();
    const data=await new Response(bytes[0]===31 && bytes[1]===139 ? stream.pipeThrough(new DecompressionStream('gzip')) : stream).json();
    if (Object.keys(data).join()!=='items'|| !Array.isArray(data.items)) throw Error('只读数据无效');
    const read=async path=>{
      if(path==='api/tasks')return data;
      throw Error('只读页面');
    };
    window.ExpertPages=Object.freeze({readOnly:true,api:read,viewer:publicUrl,statusLabel:()=>'只读',
      routeHash:()=>routeHash()==='#/stats'?'#/':routeHash()});
    // Keep the same lazy media layout. There is no write or synchronization API here.
    function show(node) {
      if (node.nodeType!==1)return;
      if (node.matches('img[data-media],video[data-media]')) node.src=publicUrl(node.dataset.media);
      for (const child of node.querySelectorAll('img[data-media],video[data-media]')) child.src=publicUrl(child.dataset.media);
    }
    new MutationObserver(records=>{
      for(const r of records) {
        if(r.type==='attributes')show(r.target);
        else for(const node of r.addedNodes)show(node);
      }
    }).observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['data-media']});
    addEventListener('hashchange',()=>{
      const fragment=location.hash.slice(1);
      if (new URLSearchParams(fragment.startsWith('/')?fragment.split('?')[1]:fragment).get('key')) location.reload();
    });
    const app=document.createElement('script');
    app.src=new URL(loader.dataset.app || 'app.js',location.href).href;
    document.body.append(app);
  }
  if (code) {
    unlock(code).catch(()=>failure('无法打开邀请链接，请检查链接是否完整。'));
  } else if (isAsset) {
    failure('此媒体链接不完整。');
  } else {
    readPublicCatalog().catch(()=>failure('题目加载失败，请重试。'));
  }
})();
