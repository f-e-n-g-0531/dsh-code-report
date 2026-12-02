import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';

const pageErrors=new WeakMap();
test.beforeEach(async({page})=>{
 const errors=[];pageErrors.set(page,errors);page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/*',async route=>{const url=new URL(route.request().url());if(url.protocol==='http:'&&url.origin==='http://127.0.0.1:4178')return route.continue();errors.push('Unexpected external request '+url.origin);return route.abort('blockedbyclient');});
});
test.afterEach(async({page})=>{expect(pageErrors.get(page)||[],'no uncaught browser exception').toEqual([]);});

const capture=page=>page.getByRole('button',{name:'开始执行 · 采集差异',exact:true});
const generate=page=>page.getByRole('button',{name:'开始执行 · 生成报告',exact:true});
const report=page=>page.locator('article.cr-report');
const consent=page=>page.getByRole('checkbox',{name:/我确认向上方指定模型发送/});
const stats=page=>page.evaluate(()=>window.fixture.getStats());
const paidReads=calls=>{const captureIds=new Set(calls.filter(call=>call.endpoint==='preview-start').map(call=>call.payload.operationId));return calls.filter(call=>call.endpoint==='result'&&!captureIds.has(call.payload.operationId));};
async function open(page,options={}){
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 await page.addInitScript(value=>{window.__fixtureOptions=value;},options);
 await page.goto('/');await expect(page.getByRole('heading',{name:'发布报告配置'})).toBeVisible();
 return errors;
}
async function expandProject(page,index=1){const expand=page.getByRole('button',{name:'展开项目 '+index,exact:true});if(await expand.count())await expand.click();await expect(page.getByRole('button',{name:'收起项目 '+index,exact:true})).toHaveAttribute('aria-expanded','true');}
async function selectGit(page){
 await expect(page.getByRole('checkbox',{name:'纳入项目 1',exact:true})).toBeVisible();
 await page.getByRole('checkbox',{name:'纳入项目 1',exact:true}).check();await expandProject(page);
 await page.getByRole('combobox',{name:'GIT 分支 A 1',exact:true}).fill('main');
 await page.getByRole('combobox',{name:'GIT 分支 B 1',exact:true}).fill('release');
 await expect(capture(page)).toBeEnabled();
}
async function workflow(page,states){await expect(page.locator('.cr-stage')).toHaveCount(3);for(const [index,state]of states.entries())await expect(page.locator('.cr-stage').nth(index)).toHaveAttribute('data-state',state);await expect(page.locator('.cr-stage[aria-current=step]')).toHaveCount(states.filter(state=>state==='active').length);}
async function collect(page){await capture(page).click();await expect(report(page)).toContainText('本地证据');}
async function route(page){await page.getByRole('checkbox',{name:'使用 DSH 默认模型',exact:true}).uncheck();await page.getByRole('textbox',{name:'DSH 提供方 ID',exact:true}).fill('fixture');await page.getByRole('textbox',{name:'模型 ID',exact:true}).fill('mock');await page.getByRole('button',{name:'更新分析计划',exact:true}).click();await expect(consent(page)).toBeEnabled();}
async function analyze(page){await route(page);await consent(page).check();await generate(page).click();await expect(report(page)).toContainText('模型报告');}

test('workbench separates configuration, confirmation, and results',async({page})=>{
 await open(page);await selectGit(page);
 const config=page.getByRole('region',{name:'配置发布范围',exact:true});
 const review=page.getByRole('region',{name:'采集与确认',exact:true});
 const output=page.getByRole('region',{name:'执行与结果',exact:true});
 await expect(config.getByRole('textbox',{name:'报告标题'})).toBeVisible();
 await expect(config.getByRole('button',{name:'开始执行 · 采集差异'})).toHaveCount(0);
 await expect(review.getByRole('button',{name:'开始执行 · 采集差异'})).toBeEnabled();
 await collect(page);
 await expect(review.getByRole('region',{name:'发送确认'})).toBeVisible();
 await expect(review.getByRole('button',{name:'开始执行 · 生成报告'})).toBeDisabled();
 await expect(output.locator('article.cr-report')).toContainText('本地证据');
 expect((await stats(page)).modelCalls).toBe(0);
});

test('background analysis honors selected concurrency and recovers by task identity',async({page})=>{
 await open(page,{asyncGenerate:true,holdGenerate:true,analysisBatches:8});await selectGit(page);await collect(page);
 const width=page.getByRole('combobox',{name:'模型并发路数'});await expect(width).toHaveValue('2');
 await consent(page).check();await width.selectOption('3');await expect(consent(page)).not.toBeChecked();await expect(generate(page)).toBeDisabled();
 await consent(page).check();await generate(page).click();
 await expect.poll(async()=>(await stats(page)).calls.filter(x=>x.endpoint==='generate-start').length).toBe(1);
 const call=(await stats(page)).calls.find(x=>x.endpoint==='generate-start');expect(call.payload.concurrency).toBe(3);expect(call.payload.backendInstanceId).toBe('fixture-backend');
 await page.evaluate(()=>window.fixture.releaseGenerate());await expect(report(page)).toContainText('模型报告 a');
 const snapshot=await stats(page);expect(snapshot.modelCalls).toBe(1);expect(snapshot.calls.filter(x=>x.endpoint==='generate')).toHaveLength(0);
 expect(snapshot.calls.some(x=>x.endpoint==='result'&&x.payload.operationId===call.payload.operationId)).toBe(true);
});

for(const reportSaveFailure of [false,true])test('report workspace save status survives lost response '+reportSaveFailure,async({page})=>{
 await open(page,{reportSaveFailure,failGenerateResponse:true});await selectGit(page);await collect(page);await route(page);await consent(page).check();await generate(page).click();await expect(report(page)).toContainText('模型报告 a');
 if(reportSaveFailure)await expect(page.getByRole('alert').filter({hasText:'保存到工作区失败'})).toBeVisible();
 else await expect(page.getByRole('status').filter({hasText:'报告已保存到工作区：'})).toContainText('G:/fixture/a/dsh-code-report-reports/report.md');
 expect((await stats(page)).modelCalls).toBe(1);await expect(page.getByRole('button',{name:'下载 .md 文件',exact:true})).toBeEnabled();
});

test('saved reports reopen after refresh without replacing current workspace output',async({page})=>{
 const first={id:'one',savedAt:'2026-12-02T01:00:00.000Z',sizeBytes:200,markdown:'# 第一份正式稿\n\n## 本次比较范围\n\n- 第一份比较'};
 const second={id:'two',savedAt:'2026-12-02T02:00:00.000Z',sizeBytes:220,markdown:'# 第二份正式稿\n\n## 本次比较范围\n\n- 第二份比较'};
 await open(page,{reportHistory:{'G:/fixture/a':[second,first]}});
 await selectGit(page);await collect(page);
 const details=page.locator('.cr-report-history'),summary=details.locator('summary'),history=details.getByRole('region',{name:'历史报告正文'});
 expect((await stats(page)).calls.some(call=>call.endpoint.startsWith('report-history'))).toBe(false);
 await summary.click();await details.getByRole('button',{name:/打开历史报告 .* one/}).click();
 await expect(history).toContainText('第一份比较');await expect(report(page).first()).toContainText('本地证据');
 await page.reload();await summary.click();await details.getByRole('button',{name:/打开历史报告 .* two/}).click();
 await expect(history).toContainText('第二份比较');
 await page.evaluate(()=>window.fixture.switchSession('b'));await expect(history).toHaveCount(0);await summary.click();
 await expect(details).toContainText('此工作区没有已保存的正式报告');
 expect((await stats(page)).modelCalls).toBe(0);
});

test('configuration load and save use current workspace RPC, not browser storage',async({page})=>{
 await open(page);await selectGit(page);const title=page.getByRole('textbox',{name:'报告标题',exact:true});
 await title.fill('工作目录 A');await page.getByRole('button',{name:'保存配置',exact:true}).click();
 await expect(page.getByRole('status').filter({hasText:'已保存到当前工作目录'})).toBeVisible();
 expect(await page.evaluate(()=>localStorage.length)).toBe(0);
 await title.fill('未保存');await page.getByRole('button',{name:'恢复已保存',exact:true}).click();await expect(title).toHaveValue('工作目录 A');
 await page.evaluate(()=>window.fixture.switchSession('b'));await expect(title).toHaveValue('版本发布报告');
 await page.evaluate(()=>window.fixture.switchSession('a'));await expect(title).toHaveValue('工作目录 A');
 const snapshot=await stats(page);expect(snapshot.calls.filter(c=>c.endpoint==='configuration-save')).toHaveLength(1);expect(snapshot.calls.filter(c=>c.endpoint==='configuration-load')).toHaveLength(3);expect(snapshot.modelCalls).toBe(0);
});

test('restoring workspace configuration blocks preview edits and paid generation until settled',async({page})=>{
 await open(page);await selectGit(page);await page.getByRole('button',{name:'保存配置',exact:true}).click();
 await expect(page.getByRole('status').filter({hasText:'已保存到当前工作目录'})).toBeVisible();
 await collect(page);await route(page);await consent(page).check();await expect(generate(page)).toBeEnabled();
 await page.evaluate(()=>window.fixture.configure({holdConfigurationLoad:true}));await page.getByRole('button',{name:'恢复已保存',exact:true}).click();
 await expect(generate(page)).toBeDisabled();await expect(page.getByRole('textbox',{name:'模型 ID',exact:true})).toBeDisabled();await expect(consent(page)).toBeDisabled();
 expect((await stats(page)).modelCalls).toBe(0);await page.evaluate(()=>window.fixture.releaseConfiguration());
 await expect(page.getByRole('button',{name:'恢复已保存',exact:true})).toBeEnabled();await expect(consent(page)).toHaveCount(0);expect((await stats(page)).modelCalls).toBe(0);
});

test('workspace configuration save failure is shown without claiming success',async({page})=>{
 await open(page,{failConfigurationSave:true});await selectGit(page);await page.getByRole('button',{name:'保存配置',exact:true}).click();
 await expect(page.getByRole('status').filter({hasText:'保存失败：工作目录配置保存失败'})).toBeVisible();
});

for(const width of [390,1280])test('SSH help tooltip is hidden by default and supports hover keyboard and touch '+width,async({page})=>{
 await page.setViewportSize({width,height:900});await open(page);await selectGit(page);
 const trigger=page.getByRole('button',{name:'SSH 配置说明 1',exact:true}),tip=page.locator('#cr-ssh-hint-0');
 const heading=page.locator('#cr-row-0 .cr-ssh-heading'),label=heading.locator('label'),input=page.getByRole('textbox',{name:'SSH 私钥文件或目录（可选） 1',exact:true});
 await expect(tip).toBeHidden();await label.hover();await expect(tip).toBeHidden();await heading.hover({position:{x:2,y:2}});await expect(tip).toBeHidden();await input.hover();await expect(tip).toBeHidden();
 await trigger.hover();await expect(tip).toBeVisible();await label.hover();await expect(tip).toBeHidden();await trigger.hover();await expect(tip).toBeVisible();
 await tip.hover();await expect(tip).toBeVisible();await expect(tip).toContainText('默认 config 和 known_hosts');
 const box=await tip.boundingBox();expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(width);
 await page.mouse.move(0,0);await expect(tip).toBeHidden();await trigger.focus();await expect(tip).toBeVisible();
 await page.keyboard.press('Escape');await expect(tip).toBeHidden();await trigger.click();await expect(tip).toBeVisible();
 await page.getByRole('textbox',{name:'SSH 私钥文件或目录（可选） 1',exact:true}).focus();await expect(tip).toBeHidden();
 expect((await stats(page)).modelCalls).toBe(0);
});

for(const directory of ['D:/SSH keys/中文/.ssh','D:/SSH keys/中文/fork_ssh_key'])test('custom SSH path saves, restores and reaches refs and capture without model calls: '+directory,async({page})=>{
 await open(page);await selectGit(page);
 const input=page.getByRole('textbox',{name:'SSH 私钥文件或目录（可选） 1',exact:true});
 await input.fill(directory);await page.getByRole('button',{name:'保存配置',exact:true}).click();
 await input.fill('');await page.getByRole('button',{name:'恢复已保存',exact:true}).click();
 await expect(input).toHaveValue(directory);
 await page.getByRole('button',{name:'读取远端分支/标签',exact:true}).click();
 await expect.poll(async()=>((await stats(page)).calls.findLast(call=>call.endpoint==='refs'))?.payload.sshDirectory).toBe(directory);
 await collect(page);
 const snapshot=await stats(page);expect(snapshot.calls.find(call=>call.endpoint==='preview-start').payload.request.repositories[0].sshDirectory).toBe(directory);expect(snapshot.modelCalls).toBe(0);
 await page.getByRole('combobox',{name:'Git 读取方式 1',exact:true}).selectOption('local');
 await expect(input).toHaveCount(0);
});

test('DSH default model needs no manual IDs and remains pinned until recapture',async({page})=>{
 await open(page);await selectGit(page);await collect(page);await expect(page.getByRole('checkbox',{name:'使用 DSH 默认模型',exact:true})).toBeChecked();await expect(page.getByRole('textbox',{name:'DSH 提供方 ID',exact:true})).toHaveCount(0);await expect(page.getByText('default-fixture / default-mock',{exact:true})).toBeVisible();await expect(generate(page)).toBeDisabled();expect((await stats(page)).modelCalls).toBe(0);await consent(page).check();await generate(page).click();await expect(report(page)).toContainText('模型报告');const calls=(await stats(page)).calls.filter(c=>c.endpoint==='generate');expect(calls).toHaveLength(1);expect(calls[0].payload.route).toEqual({mode:'default',provider:'default-fixture',model:'default-mock'});
});
test('missing DSH default fails closed and manual override clears approval',async({page})=>{
 await open(page,{noDefaultModel:true});await selectGit(page);await collect(page);await consent(page).check();await expect(generate(page)).toBeDisabled();await expect(page.getByText(/未能读取 DSH 默认模型/)).toBeVisible();await route(page);await expect(consent(page)).not.toBeChecked();await expect(generate(page)).toBeDisabled();await consent(page).check();await generate(page).click();await expect(report(page)).toContainText('模型报告');expect((await stats(page)).modelCalls).toBe(1);
});

test('lost short capture start and result responses recover one detached task without recapture or model dispatch',async({page})=>{
 await open(page,{holdPreview:true,failPreviewStartResponse:true,failCaptureResultOnce:true});await selectGit(page);await capture(page).click();await expect(page.getByText(/采集连接暂时失联/).first()).toBeVisible();await expect(capture(page)).toBeDisabled();
 await expect.poll(async()=>(await stats(page)).calls.filter(call=>call.endpoint==='result').length).toBeGreaterThanOrEqual(2);let observed=await stats(page);const start=observed.calls.filter(call=>call.endpoint==='preview-start');expect(start).toHaveLength(1);expect(observed.captureTasks).toMatchObject([{status:'pending',sessionId:'a',operationId:start[0].payload.operationId}]);expect(observed.calls.filter(call=>call.endpoint==='result').every(call=>call.payload.operationId===start[0].payload.operationId)).toBe(true);expect(observed.modelCalls).toBe(0);
 await page.evaluate(()=>window.fixture.releasePreview());await expect(report(page)).toContainText('本地证据 a');observed=await stats(page);expect(observed.calls.filter(call=>call.endpoint==='preview-start')).toHaveLength(1);expect(observed.calls.filter(call=>call.endpoint==='preview-cancel'||call.endpoint==='generate')).toHaveLength(0);expect(observed.modelCalls).toBe(0);expect(observed.captureTasks[0].status).toBe('completed');
});
test('explicit capture cancellation stops backend task before a new capture and never leaks stale preview',async({page})=>{
 await open(page,{delayPreview:1200});await selectGit(page);await capture(page).click();await expect.poll(async()=>(await stats(page)).captureTasks.length).toBe(1);await expect(capture(page)).toBeDisabled();await page.getByRole('button',{name:'取消',exact:true}).click();await expect.poll(async()=>(await stats(page)).captureTasks[0].status).toBe('stopped');await expect(report(page)).toHaveCount(0);
 await page.evaluate(()=>window.fixture.configure({delayPreview:0}));await collect(page);await expect.poll(async()=>(await stats(page)).settledPreviews).toBe(2);const observed=await stats(page),starts=observed.calls.filter(call=>call.endpoint==='preview-start'),cancel=observed.calls.find(call=>call.endpoint==='preview-cancel');expect(starts).toHaveLength(2);expect(starts[0].payload.operationId).not.toBe(starts[1].payload.operationId);expect(cancel.payload.operationId).toBe(starts[0].payload.operationId);expect(observed.captureTasks.map(task=>task.status)).toEqual(['stopped','completed']);expect(observed.modelCalls).toBe(0);await expect(report(page)).toContainText('本地证据 a');
});

// Constrain only the synthetic host slot; no plugin internal style overrides.
async function constrainHost(page){await page.addStyleTag({content:'html,body{height:100%;overflow:hidden}#fixture-controls{display:none}#root{position:fixed;inset:0;height:100%;display:flex;flex-direction:column;min-height:0;overflow:hidden}#root>[aria-label="模拟宿主会话"]{flex:none}#root>.cr-root{flex:1 1 0;min-height:0}'});}
async function assertNoNestedScroll(page){
 const nodes=await page.locator('.cr-table-scroll,article.cr-report,.cr-report-table,.cr-root pre,#cr-capture-reason,.cr-root textarea').evaluateAll(elements=>elements.filter(element=>element.getClientRects().length&&element.clientHeight>0).map(element=>{const s=getComputedStyle(element);return {node:element.tagName+'.'+element.className,x:s.overflowX,y:s.overflowY,maxHeight:s.maxHeight,w:element.clientWidth,sw:element.scrollWidth,h:element.clientHeight,sh:element.scrollHeight};}));
 for(const node of nodes){expect(['auto','scroll'].includes(node.x),node.node+' horizontal scroll container').toBe(false);expect(['auto','scroll'].includes(node.y),node.node+' vertical scroll container').toBe(false);expect(node.sw,node.node+' horizontal content fully fits').toBeLessThanOrEqual(node.w+2);expect(node.sh,node.node+' vertical content not clipped').toBeLessThanOrEqual(node.h+2);expect(node.maxHeight,node.node+' no height cap').toBe('none');}
 const size=await page.evaluate(()=>({docH:document.documentElement.scrollHeight,docW:document.documentElement.scrollWidth,h:innerHeight,w:innerWidth,root:document.querySelector('.cr-root').scrollWidth,rw:document.querySelector('.cr-root').clientWidth,layout:[...document.querySelector('#root').children].map(e=>({class:e.className,h:e.getBoundingClientRect().height,sh:e.scrollHeight,overflow:getComputedStyle(e).overflow,flex:getComputedStyle(e).flex})),rh:document.querySelector('.cr-root').clientHeight,rsh:document.querySelector('.cr-root').scrollHeight}));expect(size.docH,JSON.stringify(size)).toBeLessThanOrEqual(size.h+2);expect(size.docW).toBeLessThanOrEqual(size.w+2);expect(size.root).toBeLessThanOrEqual(size.rw+2);
}
async function wheelOuter(page,target){
 await target.scrollIntoViewIfNeeded();const box=await target.boundingBox();expect(box).not.toBeNull();await page.mouse.move(Math.min(page.viewportSize().width-20,Math.max(20,box.x+box.width/2)),Math.min(page.viewportSize().height-60,Math.max(80,box.y+30)));
 const before=await page.locator('.cr-root').evaluate(element=>element.scrollTop);await page.mouse.wheel(0,360);await expect.poll(()=>page.locator('.cr-root').evaluate(element=>element.scrollTop)).toBeGreaterThan(before);expect(await target.evaluate(element=>element.scrollTop)).toBe(0);expect(await page.evaluate(()=>document.scrollingElement.scrollTop)).toBe(0);
}
for(const theme of ['light','dark'])test('host '+theme+' opposite system without brand preserves contrast and body',async({page},info)=>{
 const system=theme==='dark'?'light':'dark';await page.emulateMedia({colorScheme:system,reducedMotion:'reduce'});await page.setViewportSize({width:1280,height:1000});await open(page,{theme,count:2});await constrainHost(page);await selectGit(page);
 const measured=await page.evaluate(()=>{
  const root=document.querySelector('.cr-root'),body=getComputedStyle(document.body),canvas=document.createElement('canvas');canvas.width=canvas.height=1;const ctx=canvas.getContext('2d',{willReadFrequently:true});const rgba=color=>{ctx.clearRect(0,0,1,1);ctx.fillStyle=color;ctx.fillRect(0,0,1,1);const p=ctx.getImageData(0,0,1,1).data;return [p[0],p[1],p[2],p[3]/255];};const over=(top,bottom)=>[0,1,2].map(i=>top[i]*top[3]+bottom[i]*(1-top[3])).concat(1);
  const bg=e=>{const chain=[];for(let p=e;p;p=p.parentElement)chain.unshift(p);return chain.reduce((color,p)=>over(rgba(getComputedStyle(p).backgroundColor),color),[255,255,255,1]);};const luminance=c=>c.slice(0,3).map(x=>{x/=255;return x<=.04045?x/12.92:((x+.055)/1.055)**2.4;}).reduce((a,v,i)=>a+v*[.2126,.7152,.0722][i],0);const ratio=(a,b)=>{a=luminance(a);b=luminance(b);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);};
  const colors=[...root.querySelectorAll('header small,.cr-stage strong,.cr-stage span,.cr-readonly-badge,.cr-mode-note,.cr-hint,label')].filter(e=>e.getClientRects().length&&e.textContent.trim()&&!e.closest('[disabled]')).map(e=>{const background=bg(e),s=getComputedStyle(e);return {text:e.textContent.trim().slice(0,70),ratio:ratio(over(rgba(s.color),background),background),color:s.color};});const input=root.querySelector('input[placeholder]'),p=getComputedStyle(input,'::placeholder'),b=bg(input),f=rgba(p.color);f[3]*=parseFloat(p.opacity);return {brand:getComputedStyle(root).getPropertyValue('--dsw-alias-brand-primary').trim(),background:body.backgroundColor,text:body.color,colors,placeholder:{opacity:p.opacity,ratio:ratio(over(f,b),b)}};
 });
 expect(measured.brand).toBe('');expect(measured.background).toBe(theme==='dark'?'rgb(16, 20, 28)':'rgb(243, 246, 251)');expect(measured.text).toBe(theme==='dark'?'rgb(237, 242, 250)':'rgb(23, 35, 56)');expect(measured.colors.length).toBeGreaterThan(10);for(const item of measured.colors)expect(item.ratio,'host '+theme+' OS '+system+' '+item.text+' '+item.color).toBeGreaterThanOrEqual(4.5);expect(measured.placeholder.opacity).toBe('1');expect(measured.placeholder.ratio).toBeGreaterThanOrEqual(4.5);await assertNoNestedScroll(page);
 await info.attach('host-'+theme+'-contrast',{body:JSON.stringify(measured),contentType:'application/json'});await page.locator('.cr-root').evaluate(e=>e.scrollTop=0);const image=info.outputPath('host-'+theme+'-system-'+system+'-no-brand.png');await page.screenshot({path:image});await info.attach('host-'+theme+'-no-brand',{path:image,contentType:'image/png'});expect((await stats(page)).modelCalls).toBe(0);expect((await stats(page)).calls.filter(call=>call.endpoint==='preview-start'||call.endpoint==='generate')).toHaveLength(0);
});

for(const theme of ['light','dark'])for(const width of [390,1280])test('visual refresh '+theme+' '+width+' configuration evidence focus and reduced motion',async({page},info)=>{
 await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'});await page.setViewportSize({width,height:1000});await open(page,{theme,count:2,mixed:true});await constrainHost(page);await selectGit(page);const selected=page.getByRole('checkbox',{name:'纳入项目 1',exact:true});await expect(selected).toBeChecked();await expect(page.getByRole('button',{name:'展开项目 2',exact:true})).toHaveAttribute('aria-expanded','false');await assertNoNestedScroll(page);
 const path=page.getByRole('textbox',{name:'项目路径 1',exact:true});await path.focus();await page.keyboard.press('Tab');const focused=await page.evaluate(()=>{const e=document.activeElement,s=getComputedStyle(e);return {keyboard:e.matches(':focus-visible'),outline:s.outlineStyle,outlineWidth:parseFloat(s.outlineWidth),shadow:s.boxShadow};});expect(focused.keyboard).toBe(true);expect((focused.outline!=='none'&&focused.outlineWidth>=2)||focused.shadow!=='none','visible keyboard focus ring').toBe(true);
 const motion=await page.locator('.cr-root, .cr-root *').evaluateAll(elements=>elements.filter(e=>e.getClientRects().length).flatMap(e=>[null,'::before','::after'].map(pseudo=>{const s=getComputedStyle(e,pseudo);return {node:e.tagName+'.'+e.className+(pseudo||''),animation:s.animationName,duration:s.animationDuration,transition:s.transitionDuration,scroll:s.scrollBehavior};})));for(const m of motion){expect(m.duration.split(',').every(t=>parseFloat(t)<=.001),m.node+' reduced animation').toBe(true);expect(m.transition.split(',').every(t=>parseFloat(t)<=.001),m.node+' reduced transition').toBe(true);expect(m.scroll,m.node+' no smooth scroll').not.toBe('smooth');}
 const shot=async(label,locator)=>{const path=info.outputPath('refresh-'+theme+'-'+width+'-'+label+'.png');if(locator)await locator.screenshot({path});else await page.screenshot({path});await info.attach('refresh-'+theme+'-'+width+'-'+label,{path,contentType:'image/png'});};
 await page.locator('.cr-root').evaluate(e=>e.scrollTop=0);await shot('configuration');await shot('project-expanded',page.locator('#cr-row-0'));await page.getByRole('button',{name:'收起项目 1',exact:true}).click();await expect(selected).toBeChecked();await expect(page.getByRole('button',{name:'展开项目 1',exact:true})).toHaveAttribute('aria-expanded','false');await shot('projects-collapsed',page.locator('.cr-repositories'));await assertNoNestedScroll(page);
 await collect(page);const result=page.locator('.cr-result');await expect(result.getByRole('heading',{name:'采集证据（尚未生成发布报告）',exact:true})).toBeVisible();await expect(result.getByRole('status').filter({hasText:'仅采集完成，未调用模型'})).toBeVisible();await expect(result.getByRole('button',{name:'下载证据清单 .md',exact:true})).toBeEnabled();await assertNoNestedScroll(page);await shot('local-evidence',result);expect((await stats(page)).modelCalls).toBe(0);expect((await stats(page)).calls.filter(call=>call.endpoint==='generate')).toHaveLength(0);expect((await stats(page)).calls.filter(call=>call.endpoint==='preview-start')).toHaveLength(1);
});

for(const width of [380,1280])test('one constrained outer scroll reaches 500 projects and long five-section report '+width,async({page},info)=>{
 test.setTimeout(60000);await page.setViewportSize({width,height:900});const token='very_long_identifier_'.repeat(35);
 const markdown=['# 模型报告 · 长内容滚动验收','','## 改动内容','','模型报告 · 长内容滚动验收','',...Array.from({length:30},(_,i)=>'段落 '+i+'：'+token+'\n'),'| '+Array.from({length:8},(_,i)=>'列'+i).join(' | ')+' |','| '+Array(8).fill('---').join(' | ')+' |','| '+Array(8).fill(token).join(' | ')+' |','','~~~text',...Array.from({length:90},(_,i)=>'line '+i+' '+token),'~~~','','<details>','<summary>技术附录 · 长内容</summary>','',...Array.from({length:20},(_,i)=>'附录 '+i+' '+token+'\n'),'附录终点 END_APPENDIX','</details>','','正文终点 END_REPORT'].join('\n');
 await open(page,{count:500,richReport:markdown});await constrainHost(page);await expect(page.getByRole('checkbox',{name:/^纳入项目 [0-9]+$/})).toHaveCount(500);await assertNoNestedScroll(page);await wheelOuter(page,page.locator('#cr-row-1'));
 await expect(page.locator('.cr-project-config input,.cr-project-endpoint input')).toHaveCount(0);await expect(page.locator('.cr-root details[open]')).toHaveCount(0);await page.getByRole('button',{name:'展开项目 500',exact:true}).scrollIntoViewIfNeeded();await expect(page.getByRole('button',{name:'展开项目 500',exact:true})).toBeInViewport();await selectGit(page);await page.getByRole('button',{name:'收起项目 1',exact:true}).click();
 await page.getByText('3. 附带项目源码（可选）',{exact:true}).click();const textarea=page.getByRole('textbox',{name:'源码上下文路径',exact:true});const originalHeight=await textarea.evaluate(element=>element.clientHeight);const paths=Array.from({length:70},(_,i)=>'client/source-'+i+'.ts').join('\n');await textarea.fill(paths);await expect(textarea).toHaveValue(paths);const textareaMetrics=await textarea.evaluate(element=>({height:element.clientHeight,scrollHeight:element.scrollHeight,fieldSizing:getComputedStyle(element).fieldSizing,overflow:getComputedStyle(element).overflow}));expect(textareaMetrics.height).toBeGreaterThan(originalHeight);await info.attach('textarea-autogrow-'+width,{body:JSON.stringify({initialHeight:originalHeight,...textareaMetrics,lines:70}),contentType:'application/json'});await assertNoNestedScroll(page);await wheelOuter(page,textarea);await expect(textarea).toHaveValue(paths);
 await collect(page);await analyze(page);const document=report(page);await assertNoNestedScroll(page);await wheelOuter(page,document.locator('.cr-report-table'));
 await expect(document.getByText('附录终点 END_APPENDIX',{exact:true})).toHaveCount(0);await document.getByText('正文终点 END_REPORT',{exact:true}).scrollIntoViewIfNeeded();await expect(document.getByText('正文终点 END_REPORT',{exact:true})).toBeInViewport();
 await expect(page.locator('.cr-report-raw')).toHaveCount(0);await assertNoNestedScroll(page);expect((await stats(page)).modelCalls).toBe(1);expect((await stats(page)).calls.filter(call=>call.endpoint==='generate')).toHaveLength(1);
 const image=info.outputPath('outer-scroll-end-'+width+'.png');await page.screenshot({path:image});await info.attach('outer-scroll-end-'+width,{path:image,contentType:'image/png'});
});

for(const width of [380,1280])test('projects default collapsed, toggle independently, preserve values and locate hidden errors '+width,async({page},info)=>{
 await page.setViewportSize({width,height:1100});await open(page,{count:2,mixed:true});const row1=page.locator('#cr-row-0'),row2=page.locator('#cr-row-1');await expect(row1).toBeVisible();await expect(row2).toBeVisible();await expect(row1.locator(':scope > td')).toHaveCount(5);await expect(row2.locator(':scope > td')).toHaveCount(5);
 const toggle=index=>page.getByRole('button',{name:new RegExp('^(?:展开|收起)项目 '+index+'$')});for(const index of [1,2]){await expect(toggle(index)).toHaveAttribute('aria-expanded','false');await expect(page.getByRole('button',{name:'移除项目 '+index,exact:true})).toBeVisible();}
 await expect(row1.locator('[aria-label="项目路径 1"]')).toHaveCount(0);await expect(row1.locator('[aria-label="项目路径 1"]')).not.toBeVisible();await page.getByRole('checkbox',{name:'纳入项目 1',exact:true}).check();await page.getByRole('checkbox',{name:'纳入项目 2',exact:true}).check();await expect(toggle(1)).toHaveAttribute('aria-expanded','false');await expect(toggle(2)).toHaveAttribute('aria-expanded','false');
 await toggle(1).focus();await page.keyboard.press('Enter');await expect(toggle(1)).toHaveAttribute('aria-expanded','true');await expect(toggle(2)).toHaveAttribute('aria-expanded','false');await page.getByRole('combobox',{name:'GIT 分支 A 1',exact:true}).fill('main');await page.getByRole('combobox',{name:'GIT 分支 B 1',exact:true}).fill('release');await page.getByRole('combobox',{name:'版本 A 1',exact:true}).fill('v1');await toggle(2).focus();await page.keyboard.press('Space');await expect(toggle(2)).toHaveAttribute('aria-expanded','true');await expect(page.getByRole('textbox',{name:'SVN 分支 A 2',exact:true})).toHaveValue('trunk');
 await toggle(1).click();await expect(toggle(1)).toHaveAttribute('aria-expanded','false');await expect(toggle(2)).toHaveAttribute('aria-expanded','true');await expect(row1.locator('[aria-label="版本 A 1"]')).toHaveCount(0);await expect(row1.locator('.cr-project-comparison')).toHaveText('A：main @ v1 → B：release @ 最新提交');await expect(page.getByRole('checkbox',{name:'纳入项目 1',exact:true})).toBeChecked();await toggle(2).click();await expandProject(page,2);
 const search=page.getByRole('textbox',{name:'搜索项目路径',exact:true});await search.fill('project-1');await expect(row1).toHaveCount(0);await page.locator('.cr-bulk summary').click();await page.locator('.cr-bulk').getByRole('textbox',{name:'B 目标',exact:true}).fill('v2');await page.getByRole('button',{name:'应用到已选 GIT 项目',exact:true}).click();await search.fill('');await expect(row1.locator('[aria-label="版本 A 1"]')).toHaveCount(0);await expect(row1.locator('.cr-project-comparison')).toHaveText('A：main @ v1 → B：release @ v2');await expect(toggle(1)).toHaveAttribute('aria-expanded','false');await expect(toggle(2)).toHaveAttribute('aria-expanded','true');
 await expandProject(page);await expect(row1.locator('[aria-label="版本 A 1"]')).toHaveValue('v1');await expect(row1.locator('[aria-label="版本 B 1"]')).toHaveValue('v2');await expect(page.getByRole('combobox',{name:'GIT 分支 A 1',exact:true})).toHaveValue('main');await page.getByRole('textbox',{name:'项目路径 1',exact:true}).fill('');await toggle(1).click();await expect(row1.locator('.cr-project-error')).toBeVisible();await search.fill('project-1');await page.getByRole('button',{name:'定位首个错误项目',exact:true}).click();await expect(search).toHaveValue('');await expect(toggle(1)).toHaveAttribute('aria-expanded','true');await expect(page.getByRole('textbox',{name:'项目路径 1',exact:true})).toBeFocused();
 const observed=await stats(page);expect(observed.calls.filter(call=>['refs','preview-start','generate'].includes(call.endpoint))).toHaveLength(0);expect(observed.modelCalls).toBe(0);await expect(page.getByRole('checkbox',{name:'纳入项目 2',exact:true})).toBeChecked();const screenshot=info.outputPath('project-collapse-'+width+'.png');await page.locator('.cr-repositories').screenshot({path:screenshot});await info.attach('project-collapse-'+width,{path:screenshot,contentType:'image/png'});
});

test('reader report shows only five sections and leaves untrusted markup inert',async({page},info)=>{
 const markdown=['# 内部标题','## 改动内容','模型报告 · 可读发布摘要','## 对外接口变更','','- 标识符 auth&#95;token 与 hex&#x5f;id','- 结论仍需人工复核','','| 接口 | 影响 |','| --- | --- |','| GET /api&#95;user | 待确认 |','','<details>','<summary>技术附录 · 证据索引</summary>','INTERNAL_TEXT','</details>','','源文本：<script>window.fixtureInjected=true</script>','<img src="https://attacker.invalid/beacon" onerror="window.fixtureInjected=true">','[危险跳转](javascript:window.fixtureInjected=true)','![外部图片](https://attacker.invalid/image.png)'].join('\n');
 await open(page,{richReport:markdown});await selectGit(page);await collect(page);await analyze(page);const document=report(page);
 await expect(document.getByRole('heading',{level:2})).toHaveText(['本次比较范围','对外接口变更','QA 测试范围','待补充与待确认','改动内容']);
 await expect(document.getByText('标识符 auth_token 与 hex_id',{exact:true})).toBeVisible();
 await expect(document.getByRole('cell',{name:'GET /api_user',exact:true})).toBeVisible();
 await expect(document.locator('details,script,img,iframe,object,embed,svg,[onerror],[onclick],a[href^="javascript:"],a[href^="http"]')).toHaveCount(0);
 await expect(document).not.toContainText('INTERNAL_TEXT');await expect(page.locator('.cr-report-raw')).toHaveCount(0);expect(await page.evaluate(()=>window.fixtureInjected)).toBeUndefined();
 expect((await stats(page)).modelCalls).toBe(1);
 const image=info.outputPath('readable-report.png');await page.locator('.cr-result').screenshot({path:image});await info.attach('safe-readable-report',{path:image,contentType:'image/png'});
});

test('client report puts change details last and opens only reader-safe details',async({page})=>{
 const rich=['## 本次比较范围','- 版本 A → B','## 对外接口变更','- SDK 候选接口：Load 需核对旧调用','## 影响范围','- 【更新提醒】切场景时留意旧资源残留。','- 【换包后回归】检查场景残留','- 【换包前核对】【成套重编】使用旧调用的项目需核对回调','- 【换包前核对】【成套重编】插件需验证链接','## QA 测试范围','### QA 可执行测试','- 正常场景回归','### 研发专项验证','- 研发专项｜P1｜核对引擎内部编译','- 研发专项｜P0｜目标包使用时先确认可启动','## 未知和待确认','- 旧二进制兼容待确认','- 【交付风险】只有目标包使用该模板时，需引擎确认能否编译。','## 改动内容','- 保留内部行为说明','<details>','<summary>技术附录</summary>','PRIVATE_APPENDIX','</details>'].join('\n');
 await open(page,{richReport:rich});await selectGit(page);await collect(page);await route(page);await consent(page).check();await generate(page).click();
 const doc=report(page);await expect(doc.getByRole('heading',{level:2}).last()).toHaveText('改动内容');
 await expect(doc.getByRole('heading',{name:'更新后要注意什么'})).toBeVisible();
 await expect(doc.getByText('切场景时留意旧资源残留。')).toBeVisible();
 await expect(doc.getByRole('heading',{name:'这些情况需要确认'})).toBeVisible();
 await expect(doc.getByText(/只有目标包使用该模板时/)).toHaveCount(1);
 await expect(doc.getByRole('heading',{level:4})).toHaveCount(0);
 await doc.getByText('查看其他接入与回归说明',{exact:true}).click();
 await expect(doc.getByRole('heading',{level:4})).toHaveCount(0);
 await expect(doc.getByText(/成套重编与链接/)).toHaveCount(1);
 await expect(doc.getByText('使用旧调用的项目需核对回调')).toBeVisible();
 await expect(doc.getByText('插件需验证链接')).toBeVisible();
 await expect(doc.getByText(/目标包使用时先确认可启动/)).toBeVisible();
 await expect(doc.getByText('旧二进制兼容待确认')).toBeVisible();
 await expect(doc.getByText('核对引擎内部编译')).toHaveCount(0);
 await doc.getByText('研发专项验证（由引擎执行）',{exact:true}).click();
 await expect(doc.getByText('核对引擎内部编译')).toBeVisible();
 const change=doc.getByText('逐项改动明细',{exact:true});await expect(change).toBeVisible();
 await expect(doc.getByText('保留内部行为说明')).toHaveCount(0);await change.click();
 await expect(doc.getByText('保留内部行为说明')).toBeVisible();await expect(doc).not.toContainText('PRIVATE_APPENDIX');
 await expect(doc.getByText(/Load 需核对旧调用/)).toBeVisible();
});

test('single request preview distinguishes local coverage and budgeted excerpts, replan resets consent and recovery never redispatches (contract mock)',async({page})=>{
 await open(page,{failGenerateResponse:true,resultPending:true});await selectGit(page);await collect(page);
 const strategy=page.getByRole('combobox',{name:'分析策略',exact:true});await expect(strategy).toHaveValue('full');
 expect((await stats(page)).calls.find(call=>call.endpoint==='preview-start').payload.request.analysisStrategy).toBe('full');
 await consent(page).check();await strategy.selectOption('single-request');await expect(consent(page)).not.toBeChecked();await expect(consent(page)).toBeDisabled();await expect(generate(page)).toBeDisabled();
 expect((await stats(page)).calls.filter(call=>call.endpoint==='analysis-plan'||call.endpoint==='generate')).toHaveLength(0);
 // The fixture does not implement planning: explicitly supply the selected strategy's mock response.
 await page.evaluate(()=>window.fixture.configure({singleRequest:true}));await page.getByRole('button',{name:'更新分析计划',exact:true}).click();await expect(consent(page)).toBeEnabled();await expect(consent(page)).not.toBeChecked();await expect(generate(page)).toBeDisabled();
 expect((await stats(page)).calls.find(call=>call.endpoint==='analysis-plan').payload).toMatchObject({sessionId:'a',strategy:'single-request',route:{mode:'default',provider:'default-fixture',model:'default-mock'}});
 const scope=page.getByRole('region',{name:'单次摘要覆盖范围',exact:true});await expect(scope).toContainText('非模型全文覆盖');await expect(scope).toContainText('本地差异文本字节 987654');await expect(scope).toContainText('已解码 UTF-8 口径，非原始网络字节');await expect(scope).toContainText('完整文件清单 12 个');await expect(scope).toContainText('发送文件专属元数据或片段 7 个');await expect(scope).toContainText('实际发送正文片段 2 个');await expect(scope).toContainText('完全未发送文件专属证据 5 个');await expect(scope).toContainText('生成物 4 个');await expect(scope).toContainText('已发送文件也不代表其全文已发送');await expect(scope).toContainText('生成物可能只发送元数据');
 const budget=page.getByRole('spinbutton',{name:'单次输入预算',exact:true});await expect(budget).toHaveValue('');await expect(page.getByRole('spinbutton',{name:'单片输入预算',exact:true})).toHaveCount(0);await expect(page.locator('.cr-preview-metrics')).toContainText('模型请求1');
 await route(page);await expect(consent(page)).toHaveAccessibleName(/一次请求可能计费/);await expect(consent(page)).toHaveAccessibleName(/未发送正文不属于模型全文分析/);await expect(generate(page)).toBeDisabled();await consent(page).check();await budget.fill('48000');await expect(consent(page)).not.toBeChecked();await expect(generate(page)).toBeDisabled();await page.getByRole('button',{name:'更新分析计划',exact:true}).click();await expect(consent(page)).toBeEnabled();await expect(budget).toHaveValue('48000');
 expect((await stats(page)).calls.filter(call=>call.endpoint==='analysis-plan').at(-1).payload).toMatchObject({inputBudget:48000,strategy:'single-request'});expect((await stats(page)).modelCalls).toBe(0);await consent(page).check();await generate(page).click();
 const recover=page.getByRole('button',{name:'恢复已完成报告',exact:true});await expect(recover).toBeVisible();expect((await stats(page)).modelCalls).toBe(1);await recover.click();await expect(recover).toBeEnabled();await page.evaluate(()=>window.fixture.configure({resultPending:false}));await recover.click();await expect(report(page)).toContainText('模型报告 a');await expect(report(page)).toContainText('不是全文语义分析');await expect(report(page)).not.toContainText('完全未发送文件专属证据');
 const observed=await stats(page);expect(observed.modelCalls).toBe(1);expect(observed.calls.filter(call=>call.endpoint==='generate')).toHaveLength(1);expect(paidReads(observed.calls).length).toBeGreaterThanOrEqual(2);
});

test('strategy can return to full only after replanning and fresh consent (contract mock)',async({page})=>{
 await open(page,{singleRequest:true});await selectGit(page);await collect(page);
 const strategy=page.getByRole('combobox',{name:'分析策略',exact:true});await expect(strategy).toHaveValue('single-request');await consent(page).check();
 await strategy.selectOption('full');await expect(consent(page)).not.toBeChecked();await expect(consent(page)).toBeDisabled();await expect(generate(page)).toBeDisabled();
 await page.evaluate(()=>window.fixture.configure({singleRequest:false,analysisBatches:3}));await page.getByRole('button',{name:'更新分析计划',exact:true}).click();
 await expect(consent(page)).toBeEnabled();await expect(consent(page)).not.toBeChecked();await expect(consent(page)).toHaveAccessibleName(/分批调用可能多次计费/);await expect(page.locator('.cr-preview')).toContainText('计划 3 次模型请求');await expect(generate(page)).toBeDisabled();
 const before=await stats(page);expect(before.calls.filter(call=>call.endpoint==='analysis-plan')).toHaveLength(1);expect(before.calls.find(call=>call.endpoint==='analysis-plan').payload).toMatchObject({strategy:'full',route:{mode:'default',provider:'default-fixture',model:'default-mock'}});expect(before.modelCalls).toBe(0);
 await consent(page).check();await generate(page).click();await expect(report(page)).toContainText('模型报告');expect((await stats(page)).modelCalls).toBe(1);
});

test('version and remote guidance uses the shared tooltip',async({page})=>{
 await page.setViewportSize({width:390,height:900});await open(page);await selectGit(page);
 const trigger=page.getByRole('button',{name:'版本填写与远端读取说明',exact:true});
 const tip=page.getByRole('tooltip',{includeHidden:true}).filter({hasText:'远端失败不回退本地'});
 await expect(tip).toBeHidden();await trigger.hover();await expect(tip).toBeVisible();
 await expect(tip).toContainText('SVN 仍需历史读取授权');
 const box=await tip.boundingBox();expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(390);
 await trigger.focus();await page.keyboard.press('Escape');await expect(tip).toBeHidden();
 await trigger.click();await expect(tip).toBeVisible();
});

test('filter help is shown only on demand and fits a narrow viewport',async({page})=>{
 await page.setViewportSize({width:390,height:900});await open(page);await selectGit(page);
 await page.locator('summary').filter({hasText:/^2[.] 差异过滤/}).click();
 for(const [field,copy] of [['差异排除后缀','默认排除常见资源'],['差异排除文件夹名','默认排除任意层级'],['差异排除目录','仅排除明确不审查的目录']]){
  const trigger=page.getByRole('button',{name:field+'说明',exact:true});
  const tip=page.getByRole('tooltip',{includeHidden:true}).filter({hasText:copy});
  await expect(tip).toBeHidden();await trigger.hover();await expect(tip).toBeVisible();
  const box=await tip.boundingBox();expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(390);
  await tip.hover();await expect(tip).toBeVisible();await page.mouse.move(0,0);await expect(tip).toBeHidden();
  await trigger.focus();await expect(tip).toBeVisible();await page.keyboard.press('Escape');await expect(tip).toBeHidden();
  await trigger.click();await expect(tip).toBeVisible();await page.getByRole('textbox',{name:field,exact:true}).focus();await expect(tip).toBeHidden();
 }
 expect((await stats(page)).modelCalls).toBe(0);
});

test('automatic non-code exclusion is default-on, persisted and invalidates preview on edit',async({page})=>{
 await open(page);await selectGit(page);await page.locator('summary').filter({hasText:/^2[.] 差异过滤/}).click();
 const field=page.getByRole('checkbox',{name:'自动排除常见非代码文件',exact:true});
 const suffixes=page.getByRole('textbox',{name:'差异排除后缀',exact:true});
 await expect(field).toBeChecked();await expect(suffixes).toHaveValue(/\.png/);await suffixes.fill('*.png');await expect(capture(page)).toBeDisabled();
 await suffixes.fill('.sea, .png');await collect(page);
 expect((await stats(page)).calls.find(call=>call.endpoint==='preview-start').payload.request.diffExcludeSuffixes).toBe('.sea, .png');
 expect((await stats(page)).calls.find(call=>call.endpoint==='preview-start').payload.request.autoExcludeNonCode).toBe(true);
 await consent(page).check();await field.uncheck();await expect(consent(page)).toHaveCount(0);
 await page.getByRole('button',{name:'保存配置',exact:true}).click();await expect(page.getByRole('status').filter({hasText:'已保存到当前工作目录'})).toBeVisible();
 await field.check();await page.getByRole('button',{name:'恢复已保存',exact:true}).click();await expect(field).not.toBeChecked();await expect(suffixes).toHaveValue('.sea, .png');
 await collect(page);const observed=await stats(page);expect(observed.calls.filter(call=>call.endpoint==='preview-start').at(-1).payload.request.autoExcludeNonCode).toBe(false);expect(observed.modelCalls).toBe(0);
});

test('directory exclusion persists, discloses scope and invalidates approval',async({page})=>{
 await open(page);await selectGit(page);await page.locator('summary').filter({hasText:/^2[.] 差异过滤/}).click();
 const field=page.getByRole('textbox',{name:'差异排除目录',exact:true});
 await expect(field).toHaveValue('');await expect(field).toHaveAttribute('placeholder','示例：project-a|path/to/exclude/');
 const folder=page.getByRole('textbox',{name:'差异排除文件夹名',exact:true});
 await expect(folder).toHaveValue('Test');await folder.fill('../Test');await expect(capture(page)).toBeDisabled();await folder.fill('');
 await field.fill('client|../');await expect(capture(page)).toBeDisabled();
 await field.fill('client|Test/Env/');await page.getByRole('button',{name:'保存配置',exact:true}).click();await field.fill('');await page.getByRole('button',{name:'恢复已保存',exact:true}).click();await expect(field).toHaveValue('client|Test/Env/');await expect(folder).toHaveValue('');
 await collect(page);
 expect((await stats(page)).calls.find(call=>call.endpoint==='preview-start').payload.request.diffExclusions).toEqual([{repository:'client',directory:'Test/Env/'}]);
 await page.getByText('client · 明确排除 1 条变更路径',{exact:true}).click();await expect(page.getByText('Test/Env/fixture.txt · 删除；按配置排除目录 Test/Env/')).toBeVisible();
 expect((await stats(page)).calls.find(call=>call.endpoint==='preview-start').payload.request.diffExcludeFolderNames).toBe('');
 await consent(page).check();await folder.fill('Test');await expect(consent(page)).toHaveCount(0);expect((await stats(page)).modelCalls).toBe(0);
});

test('public SDK boundary textarea persists, normalizes capture and invalidates approved preview without model calls',async({page})=>{
 await open(page);await selectGit(page);await page.getByText('3. 附带项目源码（可选）',{exact:true}).click();
 const boundary=page.getByRole('textbox',{name:'公共SDK边界',exact:true}),text=' client | sdk_inc/ \nclient|include/api.h\nclient|sdk_inc/';
 await boundary.fill(text);await page.getByRole('button',{name:'保存配置',exact:true}).click();await boundary.fill('');await page.getByRole('button',{name:'恢复已保存',exact:true}).click();await expect(boundary).toHaveValue(text);
 await collect(page);let observed=await stats(page);expect(observed.calls.find(call=>call.endpoint==='preview-start').payload.request.publicApiPaths).toEqual([{repository:'client',path:'sdk_inc/'},{repository:'client',path:'include/api.h'}]);
 await consent(page).check();await boundary.fill('client|other/');await expect(page.getByRole('combobox',{name:'分析策略',exact:true})).toHaveCount(0);await expect(generate(page)).toHaveCount(0);
 await collect(page);await expect(consent(page)).not.toBeChecked();observed=await stats(page);expect(observed.calls.filter(call=>call.endpoint==='preview-start')).toHaveLength(2);expect(observed.calls.filter(call=>call.endpoint==='preview-start').at(-1).payload.request.publicApiPaths).toEqual([{repository:'client',path:'other/'}]);expect(observed.modelCalls).toBe(0);expect(observed.calls.filter(call=>call.endpoint==='generate'||call.endpoint==='analysis-plan')).toHaveLength(0);
});

for(const declaration of ['client|../private.h','missing|sdk/','client|sdk/*.h','client|.env','client|sdk/|extra'])test('invalid public SDK boundary blocks capture before dispatch: '+declaration,async({page})=>{
 await open(page);await selectGit(page);await page.getByText('3. 附带项目源码（可选）',{exact:true}).click();await page.getByRole('textbox',{name:'公共SDK边界',exact:true}).fill(declaration);await expect(capture(page)).toBeDisabled();
 await expect(page.getByRole('alert').filter({hasText:'公开 API 边界必须指定已选项目'})).toBeVisible();const observed=await stats(page);expect(observed.calls.filter(call=>call.endpoint==='preview-start'||call.endpoint==='generate')).toHaveLength(0);expect(observed.modelCalls).toBe(0);
});

test('reader downloads omit appendices for current and retained reports without changing internal evidence',async({page})=>{
 const rich='# 模型报告 a\n\n## 本次比较范围\n项目 A：a → b\n## 改动内容\n模型报告 a\n## QA 测试范围\n- 测试显示 [1](#evidence-1)\n\n<details>\n<summary>技术附录：证据与覆盖记录</summary>\n\nINTERNAL_TEXT hash-value\n</details>\n\n<details>\n<summary>采集附录：固定版本、完整文件清单与限制</summary>\n\nINTERNAL_PATH\n</details>';
 await open(page,{richReport:rich});await selectGit(page);await collect(page);await consent(page).check();await generate(page).click();await expect(report(page)).toContainText('模型报告 a');await expect(page.locator('.cr-report-raw')).toHaveCount(0);await expect(report(page)).not.toContainText('INTERNAL_TEXT');
 async function downloadClean(name){const pending=page.waitForEvent('download');await page.getByRole('button',{name,exact:true}).click();const file=await pending;const text=await readFile(await file.path(),'utf8');expect(text).toContain('测试显示');expect(text).toContain('项目 A');expect([...text.matchAll(/^## (.*)$/gm)].map(x=>x[1])).toEqual(['本次比较范围','对外接口变更','QA 测试范围','待补充与待确认','改动内容']);expect(text).not.toMatch(/附录|INTERNAL_|hash-value|#evidence-/);return text;}
 const beforeDownload=await stats(page);
 const first=await downloadClean('下载 .md 文件'),second=await downloadClean('下载 .md 文件');
 expect(second).toBe(first);expect((await stats(page)).calls).toEqual(beforeDownload.calls);
 await page.getByRole('textbox',{name:'报告标题',exact:true}).fill('新范围');await collect(page);
 expect(await downloadClean('下载上一份模型报告')).toBe(first);expect((await stats(page)).modelCalls).toBe(1);
});

test('internal evidence opens claim locations without changing the formal copy or issuing requests',async({page})=>{
 const shaA='a'.repeat(40),shaB='b'.repeat(40);
 const rich=['# 模型报告 a','## 对外接口变更','- 查询接口新增参数 [1](#evidence-1)','## QA 测试范围','- 检查无效参数 [1](#evidence-1)','- 缺失证据场景 [2](#evidence-2)','', '<details>','<summary>技术附录：分片覆盖与证据索引</summary>','','<a id="evidence-1"></a>','','- e-'+ '0'.repeat(32)+'：app / api.ts；version-diff；固定端点 '+shaA+' → '+shaB+'；原始 diff UTF-16 字符偏移（非源码行号/字节） 0–45；@@ -1 +1 @@ PRIVATE_SIGNATURE','PRIVATE_APPENDIX','</details>'].join('\n');
 await open(page,{richReport:rich});await selectGit(page);await collect(page);await consent(page).check();await generate(page).click();
 await expect(report(page)).toContainText('查询接口新增参数');
 const toggle=page.locator('.cr-report-evidence > summary'),details=page.getByRole('region',{name:'内部证据回查'});
 await expect(details).toHaveCount(0);const before=await stats(page);await toggle.click();
 await expect(details).toContainText('查询接口新增参数');await expect(details).toContainText('api.ts');await expect(details).toContainText(shaB);
 await expect(details).not.toContainText(/PRIVATE_SIGNATURE|PRIVATE_APPENDIX/);
 await details.getByRole('combobox',{name:'正文引用'}).selectOption('2');
 await expect(details.getByRole('status')).toContainText(/引用 \[2\].*未找到可靠定位/);
 await expect(details).toContainText('缺失证据场景');await expect(details).not.toContainText('api.ts');
 const pending=page.waitForEvent('download');await page.getByRole('button',{name:'下载 .md 文件',exact:true}).click();
 const text=await readFile(await (await pending).path(),'utf8');expect(text).not.toMatch(/#evidence-|PRIVATE_|api[.]ts/);
 expect((await stats(page)).calls).toEqual(before.calls);
});

test('modular report preview and download keep each project feature together',async({page})=>{
 const group=(repo,name)=>'<!-- code-report:group '+JSON.stringify(['repo',repo,name])+' -->';
 const a=group('framework','资源加载'),b=group('animation','动作预览');
 const rich=['## 本次比较范围','- **framework**：A → B','- **animation**：A → B','<!-- code-report:modules-v1 -->','## 改动内容',a,'- 请求与结果分别报告。',b,'- 新增动作预览。','## 影响范围',a,'- 【更新提醒】请等待资源就绪。','## QA 测试范围','### QA 可执行测试',b,'- QA｜P1｜运行预览。','### 研发专项验证',a,'- 研发专项｜P0｜确认旧包可加载。','<details>','<summary>技术附录</summary>','PRIVATE_DATA','</details>'].join('\n');
 await open(page,{richReport:rich});await selectGit(page);await collect(page);await consent(page).check();await generate(page).click();
 const doc=page.getByRole('article',{name:'报告正文'});
 await expect(doc.getByRole('heading',{level:2})).toHaveText(['本次比较范围','对外接口变更','QA 测试范围','待补充与待确认','改动内容']);
 await expect(doc.getByRole('heading',{level:4,name:'资源管理',exact:true})).toHaveCount(0);
 await expect(doc.getByRole('heading',{level:4,name:'动作预览',exact:true})).toHaveCount(0);
 const pendingFold=doc.getByText('查看待补充与待确认事项',{exact:true});
 await expect(pendingFold).toBeVisible();
 await expect(doc.getByText('确认旧包可加载。',{exact:false})).toHaveCount(0);
 await pendingFold.click();
 await expect(doc.getByText('确认旧包可加载。',{exact:false})).toBeVisible();
 await expect(doc.getByText('请求与结果分别报告。',{exact:true})).toHaveCount(0);
 const changeFold=doc.getByText('逐项改动明细',{exact:true});
 await expect(changeFold).toHaveCount(1);
 await changeFold.click();
 await expect(doc.getByRole('heading',{level:4,name:'资源管理',exact:true})).toBeVisible();
 await expect(doc.getByRole('heading',{level:4,name:'动作预览',exact:true})).toBeVisible();
 await expect(doc.getByText('请求与结果分别报告。',{exact:true})).toBeVisible();
 await expect(doc.getByText('新增动作预览。',{exact:true})).toBeVisible();
 await changeFold.click();
 await expect(doc.getByText('新增动作预览。',{exact:true})).toHaveCount(0);
 const pending=page.waitForEvent('download');await page.getByRole('button',{name:'下载 .md 文件',exact:true}).click();
 const file=await pending;const text=await readFile(await file.path(),'utf8');
 const [,scope,,qa,pendingSection,changes]=text.split(/^## .+$/m);
 expect(scope).toContain('#### framework · 资源管理');expect(scope).toContain('请等待资源就绪。');expect(scope).not.toContain('运行预览。');
 expect(qa).toContain('运行预览。');expect(qa).not.toMatch(/^#/m);expect(qa).not.toMatch(/新增动作预览|确认旧包可加载|研发专项/);
 expect(pendingSection).toContain('确认旧包可加载。');
 expect(changes).toContain('请求与结果分别报告。');expect(changes).toContain('新增动作预览。');
 expect(text).not.toMatch(/PRIVATE_DATA|code-report:/);
});

test('local capture is evidence with no analysis claims and only explicit model approval produces release report export',async({page})=>{
 await open(page);await selectGit(page);await collect(page);await expect(page.getByRole('heading',{name:'采集证据（尚未生成发布报告）',exact:true})).toBeVisible();await expect(page.getByRole('heading',{name:'Markdown 报告',exact:true})).toHaveCount(0);await expect(page.getByRole('status').filter({hasText:'仅采集完成，未调用模型；尚无改动解释、接口影响分析或测试建议。'})).toBeVisible();await workflow(page,['complete','active','pending']);expect((await stats(page)).modelCalls).toBe(0);
 const before=await stats(page),pending=page.waitForEvent('download');await page.getByRole('button',{name:'下载证据清单 .md',exact:true}).click();const evidence=await pending;expect(evidence.suggestedFilename()).toMatch(/^captured-evidence-\d{4}-\d{2}-\d{2}[.]md$/);expect(await readFile(await evidence.path(),'utf8')).toContain('本地证据 a');expect((await stats(page)).calls).toEqual(before.calls);await expect(page.getByRole('button',{name:'下载 .md 文件',exact:true})).toHaveCount(0);
 await route(page);await expect(generate(page)).toBeDisabled();expect((await stats(page)).modelCalls).toBe(0);await consent(page).check();await generate(page).click();await expect(page.getByRole('heading',{name:'Markdown 报告',exact:true})).toBeVisible();await expect(page.getByRole('heading',{name:'采集证据（尚未生成发布报告）',exact:true})).toHaveCount(0);await workflow(page,['complete','complete','complete']);
 const generated=page.waitForEvent('download');await page.getByRole('button',{name:'下载 .md 文件',exact:true}).click();const analysis=await generated;expect(analysis.suggestedFilename()).toMatch(/^release-report-\d{4}-\d{2}-\d{2}[.]md$/);expect(await readFile(await analysis.path(),'utf8')).toContain('模型报告 a');expect((await stats(page)).modelCalls).toBe(1);expect((await stats(page)).calls.filter(call=>call.endpoint==='generate')).toHaveLength(1);
 await page.getByRole('textbox',{name:'报告标题',exact:true}).fill('新采集范围');await collect(page);await expect(page.getByRole('heading',{name:'采集证据（尚未生成发布报告）',exact:true})).toBeVisible();const previous=page.waitForEvent('download');await page.getByRole('button',{name:'下载上一份模型报告',exact:true}).click();const prior=await previous;expect(prior.suggestedFilename()).toMatch(/^release-report-\d{4}-\d{2}-\d{2}[.]md$/);expect(await readFile(await prior.path(),'utf8')).toContain('模型报告 a');expect((await stats(page)).modelCalls).toBe(1);
});

test('real DOM scan → select → local evidence → explicit consent → safe download',async({page})=>{
 const errors=await open(page);await selectGit(page);await workflow(page,['active','pending','pending']);await collect(page);await workflow(page,['complete','active','pending']);
 expect((await stats(page)).modelCalls).toBe(0);await route(page);await expect(generate(page)).toBeDisabled();
 expect((await stats(page)).calls.filter(x=>x.endpoint==='generate')).toHaveLength(0);
 await consent(page).check();await generate(page).click();await expect(report(page)).toContainText('模型报告 a');
 await workflow(page,['complete','complete','complete']);expect((await stats(page)).modelCalls).toBe(1);expect(await page.evaluate(()=>window.fixtureInjected)).toBeUndefined();
 const pending=page.waitForEvent('download');await page.getByRole('button',{name:'下载 .md 文件'}).click();const download=await pending;
 expect(download.suggestedFilename()).toMatch(/^release-report-.*[.]md$/);
 expect(await readFile(await download.path(),'utf8')).toContain('模型报告 a');expect(errors).toEqual([]);
});

test('mixed Git and SVN requires explicit history authorization before capture',async({page})=>{
 await open(page,{count:2,mixed:true});await selectGit(page);await page.getByRole('checkbox',{name:'纳入项目 2',exact:true}).check();
 await expect(capture(page)).toBeDisabled();expect((await stats(page)).calls.filter(x=>x.endpoint==='preview-start')).toHaveLength(0);
 await page.getByRole('checkbox',{name:/允许通过 SVN 工作副本地址读取历史版本/}).check();await collect(page);
 const request=(await stats(page)).calls.find(x=>x.endpoint==='preview-start').payload.request;expect(request.allowSvnNetwork).toBe(true);expect(request.repositories.map(x=>x.type)).toEqual(['git','svn']);expect((await stats(page)).modelCalls).toBe(0);
});

test('local refs and automatic batch/context inputs retain authorization boundaries',async({page})=>{
 await open(page);await selectGit(page);await page.getByRole('combobox',{name:'Git 读取方式 1',exact:true}).selectOption('local');await page.getByRole('button',{name:/^读取(?:远端|本地)分支\/标签$/}).click();
 await expect(page.getByText('已载入 3 个本地引用，在 A/B 输入中选择；不会 fetch。')).toBeVisible();
 await expect(page.getByRole('checkbox',{name:/允许分批分析较大差异/})).toHaveCount(0);await page.getByText('3. 附带项目源码（可选）',{exact:true}).click();
 await page.getByRole('textbox',{name:'源码上下文路径',exact:true}).fill('client/current.ts');
 await page.getByRole('textbox',{name:'固定版本源码路径',exact:true}).fill('client|A|src/api.ts');await collect(page);
 const request=(await stats(page)).calls.find(x=>x.endpoint==='preview-start').payload.request;expect(request.allowBatches).toBe(true);expect(request.contextPaths).toEqual(['client/current.ts']);expect(request.versionContexts).toEqual([{repository:'client',side:'A',path:'src/api.ts'}]);
 await route(page);await consent(page).check();await page.getByRole('textbox',{name:'模型 ID',exact:true}).fill('other');await expect(consent(page)).not.toBeChecked();
 await expect(consent(page)).toBeDisabled();await page.getByRole('button',{name:'更新分析计划',exact:true}).click();await consent(page).check();await page.getByRole('spinbutton',{name:'单片输入预算',exact:true}).fill('12000');await expect(consent(page)).not.toBeChecked();await expect(generate(page)).toBeDisabled();
 await page.getByRole('button',{name:'更新分析计划',exact:true}).click();await expect(consent(page)).toBeEnabled();expect((await stats(page)).modelCalls).toBe(0);
 expect((await stats(page)).calls.filter(x=>x.endpoint==='refs')).toHaveLength(1);expect((await stats(page)).calls.filter(x=>x.endpoint==='analysis-plan').at(-1).payload.inputBudget).toBe(12000);
});

test('Git defaults to explicit remote origin in refs and collection with visible source provenance',async({page})=>{
 await open(page);await selectGit(page);await expect(page.getByRole('combobox',{name:'Git 读取方式 1',exact:true})).toHaveValue('remote');
 await expect(page.getByRole('textbox',{name:'Git 远端名 1',exact:true})).toHaveValue('origin');await expect(page.getByText(/远端.*(联网|访问)|联网.*远端/).first()).toBeVisible();const safety=page.locator('#cr-row-0 details');if(await safety.count())await safety.locator('summary').click();await expect(page.locator('#cr-row-0')).toContainText('不修改');await expect(page.locator('#cr-row-0')).toContainText(/不(?:会)?回退/);
 await page.getByRole('button',{name:'读取远端分支/标签',exact:true}).click();await expect.poll(async()=>(await stats(page)).calls.filter(call=>call.endpoint==='refs').length).toBe(1);
 const refs=(await stats(page)).calls.find(call=>call.endpoint==='refs').payload;expect(refs).toMatchObject({sessionId:'a',repositoryPath:'client',gitMode:'remote',gitRemote:'origin'});
 await collect(page);const row=(await stats(page)).calls.find(call=>call.endpoint==='preview-start').payload.request.repositories[0];expect(row).toMatchObject({gitMode:'remote',gitRemote:'origin'});
 await expect(page.getByRole('group',{name:'4. 确认分析范围',exact:true})).toContainText('origin');await expect(page.getByRole('group',{name:'4. 确认分析范围',exact:true})).toContainText('2026-11-03T10:00:00.000Z');expect((await stats(page)).modelCalls).toBe(0);
});

test('classified remote authentication failure is safe, remains remote and permits explicit retry (contract mock)',async({page})=>{
 await open(page,{refsAuthFailure:true});await selectGit(page);const query=page.getByRole('button',{name:'读取远端分支/标签',exact:true});await query.click();
 const alert=page.locator('#cr-row-0').getByRole('alert');await expect(alert).toContainText('SSH 公钥认证被拒绝');await expect(alert).toContainText('DSH 运行用户使用');await expect(alert).toContainText('未回退本地版本');await expect(query).toBeEnabled();
 await expect(page.getByRole('combobox',{name:'Git 读取方式 1',exact:true})).toHaveValue('remote');await expect(page.getByRole('textbox',{name:'Git 远端名 1',exact:true})).toHaveValue('origin');await expect(page.locator('#cr-refs-0 option')).toHaveCount(0);
 // This mock sends only a classified safe hint. Backend unit tests own raw-stderr/secret filtering.
 const text=await page.locator('.cr-root').innerText();expect(text).not.toMatch(/PRIVATE KEY|raw-secret|password=|https:\/\/[^ ]+@/i);
 let calls=(await stats(page)).calls.filter(call=>call.endpoint==='refs');expect(calls).toHaveLength(1);expect(calls[0].payload).toMatchObject({gitMode:'remote',gitRemote:'origin'});
 expect((await stats(page)).calls.some(call=>call.endpoint==='preview-start'||call.endpoint==='generate')).toBe(false);
 await page.evaluate(()=>window.fixture.configure({refsAuthFailure:false}));await query.click();await expect(alert).toHaveCount(0);await expect(page.locator('#cr-refs-0 option')).toHaveCount(3);
 calls=(await stats(page)).calls.filter(call=>call.endpoint==='refs');expect(calls).toHaveLength(2);expect(calls.every(call=>call.payload.gitMode==='remote'&&call.payload.gitRemote==='origin')).toBe(true);expect((await stats(page)).modelCalls).toBe(0);
});

test('Git local offline mode is explicit and stays local for refs and collection',async({page})=>{
 await open(page);await selectGit(page);await page.getByRole('combobox',{name:'Git 读取方式 1',exact:true}).selectOption('local');
 await page.getByRole('button',{name:'读取本地分支/标签',exact:true}).click();await expect(page.getByText('已载入 3 个本地引用，在 A/B 输入中选择；不会 fetch。')).toBeVisible();
 const refs=(await stats(page)).calls.find(call=>call.endpoint==='refs').payload;expect(refs).toMatchObject({sessionId:'a',repositoryPath:'client',gitMode:'local',gitRemote:'origin'});
 await collect(page);expect((await stats(page)).calls.find(call=>call.endpoint==='preview-start').payload.request.repositories[0].gitMode).toBe('local');
 await expect(page.getByRole('group',{name:'4. 确认分析范围',exact:true})).toContainText('本地');expect((await stats(page)).modelCalls).toBe(0);
});

test('Git mode and remote edits invalidate preview and consent without changing user A B selections',async({page})=>{
 await open(page);await selectGit(page);const branchA=page.getByRole('combobox',{name:'GIT 分支 A 1',exact:true}),branchB=page.getByRole('combobox',{name:'GIT 分支 B 1',exact:true});
 await branchA.fill('custom-baseline');await branchB.fill('origin/develop');await page.getByRole('button',{name:'读取远端分支/标签',exact:true}).click();await expect(page.locator('#cr-refs-0 option')).toHaveCount(3);
 await collect(page);await route(page);await consent(page).check();await page.getByRole('textbox',{name:'Git 远端名 1',exact:true}).fill('upstream');
 await expect(page.locator('#cr-refs-0 option')).toHaveCount(0);await expect(consent(page)).toHaveCount(0);await expect(branchA).toHaveValue('custom-baseline');await expect(branchB).toHaveValue('origin/develop');
 await page.getByRole('button',{name:'读取远端分支/标签',exact:true}).click();await expect(page.locator('#cr-refs-0 option')).toHaveCount(3);
 expect((await stats(page)).calls.filter(call=>call.endpoint==='refs').at(-1).payload).toMatchObject({gitMode:'remote',gitRemote:'upstream'});
 await collect(page);await route(page);await consent(page).check();expect((await stats(page)).calls.filter(call=>call.endpoint==='preview-start').at(-1).payload.request.repositories[0].gitRemote).toBe('upstream');
 await page.getByRole('combobox',{name:'Git 读取方式 1',exact:true}).selectOption('local');await expect(page.locator('#cr-refs-0 option')).toHaveCount(0);await expect(consent(page)).toHaveCount(0);await expect(branchA).toHaveValue('custom-baseline');await expect(branchB).toHaveValue('origin/develop');
 expect((await stats(page)).modelCalls).toBe(0);expect((await stats(page)).calls.filter(call=>call.endpoint==='generate')).toHaveLength(0);
});

test('folder input preserves original request and expanded preview is visible before model authorization (contract mock)',async({page})=>{
 const directoryContextPreview={context:[
  {path:'client/src/components/Button.tsx',provenance:'workspace',encoding:'gb18030',rawHash:'1'.repeat(64),hash:'1'.repeat(64)},
  {path:'client/src/components/nested/Panel.tsx',provenance:'workspace',hash:'2'.repeat(64)},
  {path:'client/current.ts',provenance:'workspace',hash:'3'.repeat(64)},
  {repository:'client',path:'src/api.ts',provenance:'version-A',revision:'a'.repeat(40),hash:'4'.repeat(64)}
 ],limitations:['目录展开排除计数（契约模拟）：hidden=1、sensitive=1、dependency/build/cache=2、links=1、nonregular=1；未读取真实文件系统']};
 await open(page,{directoryContextPreview});await selectGit(page);
 await page.getByText('3. 附带项目源码（可选）',{exact:true}).click();
 const input=page.getByRole('textbox',{name:'源码上下文路径',exact:true});
 await expect(input).toHaveAttribute('placeholder',/app\/src\/components/);
 await input.fill('client/src/components\nclient/current.ts');
 await page.getByRole('textbox',{name:'固定版本源码路径',exact:true}).fill('client|A|src/api.ts');
 await collect(page);
 const calls=(await stats(page)).calls;const requests=calls.filter(call=>call.endpoint==='preview-start');expect(requests).toHaveLength(1);
 expect(requests[0].payload.request.contextPaths).toEqual(['client/src/components','client/current.ts']);
 expect(requests[0].payload.request.versionContexts).toEqual([{repository:'client',side:'A',path:'src/api.ts'}]);
 await expect(input).toHaveValue('client/src/components\nclient/current.ts');
 const files=page.getByRole('list',{name:'实际源码文件清单',exact:true});await expect(files).toHaveCount(0);await page.getByText('查看源码上下文及限制',{exact:true}).click();await expect(files).toBeVisible();await expect(files.getByRole('listitem')).toHaveCount(4);
 for(const item of directoryContextPreview.context){await expect(files).toContainText(item.path);await expect(files).toContainText(item.hash);}
 await expect(files).toContainText('当前工作区');await expect(files).toContainText('版本 A');await expect(files).toContainText('编码 gb18030');await expect(files).toContainText('原始字节 SHA-256');
 await expect(page.getByText('4 个实际源码文件（目录已展开）。',{exact:false})).toBeVisible();
 const limitations=page.getByRole('list',{name:'源码及采集限制',exact:true});await expect(limitations).toBeVisible();await expect(limitations).toContainText(directoryContextPreview.limitations[0]);
 await route(page);await expect(consent(page)).not.toBeChecked();await expect(generate(page)).toBeDisabled();
 expect((await stats(page)).modelCalls).toBe(0);expect((await stats(page)).calls.filter(call=>call.endpoint==='generate')).toHaveLength(0);
});

test('large context lists and over 32 batches remain bound to explicit preview authorization (contract mock)',async({page})=>{
 const contextPaths=Array.from({length:25},(_,index)=>'client/src/dir-'+index);
 const versionContexts=Array.from({length:25},(_,index)=>({repository:'client',side:'A',path:'src/old-'+index+'.ts'}));
 const directoryContextPreview={bytes:9*1024*1024,context:[...contextPaths.map((path,index)=>({path:path+'/file.ts',provenance:'workspace',hash:String(index).padStart(64,'0')})),...versionContexts.map((item,index)=>({...item,provenance:'version-A',revision:'a'.repeat(40),hash:String(index+25).padStart(64,'0')}))],limitations:['大范围契约模拟；未读取真实大仓库，不代表性能验收']};
 await open(page,{directoryContextPreview,analysisBatches:40,packing:{originalBatches:88,input:20,output:15,both:4,inputLowerBound:32,outputLowerBound:35}});await selectGit(page);
 await page.getByText('3. 附带项目源码（可选）',{exact:true}).click();
 await page.getByRole('textbox',{name:'源码上下文路径',exact:true}).fill(contextPaths.join('\n'));
 await page.getByRole('textbox',{name:'固定版本源码路径',exact:true}).fill(versionContexts.map(item=>item.repository+'|'+item.side+'|'+item.path).join('\n'));
 await expect(capture(page)).toBeEnabled();await collect(page);
 const previewCall=(await stats(page)).calls.find(call=>call.endpoint==='preview-start');expect(previewCall.payload.request.contextPaths).toEqual(contextPaths);expect(previewCall.payload.request.versionContexts).toEqual(versionContexts);expect(previewCall.payload.request.allowBatches).toBe(true);
 const files=page.getByRole('list',{name:'实际源码文件清单',exact:true});await expect(files).toHaveCount(0);await page.getByText('查看源码上下文及限制',{exact:true}).click();await expect(files.getByRole('listitem')).toHaveCount(50);await expect(files).toContainText('client/src/dir-24/file.ts');await expect(files).toContainText('src/old-24.ts');
 await expect(page.getByText('证据 9437184 字节（约 9216.0 KiB）；',{exact:false})).toBeVisible();
 await expect(page.getByText('本计划 40 片，最多同时调用 2 路模型请求，可能产生多次费用；',{exact:false})).toBeVisible();
 await page.getByText('预算与分片明细',{exact:true}).click();
 await expect(page.getByText('分片诊断：基础规划 88 片，最终 40 片；',{exact:false})).toContainText('输出处置限制 15 次');
 await route(page);await expect(generate(page)).toBeDisabled();expect((await stats(page)).modelCalls).toBe(0);
 await consent(page).check();await expect(generate(page)).toBeEnabled();await generate(page).click();await expect(report(page)).toContainText('模型报告');
 const generated=(await stats(page)).calls.filter(call=>call.endpoint==='generate');expect(generated).toHaveLength(1);expect(generated[0].payload).toMatchObject({previewId:'preview-1',planId:'plan-fixture',sendToModel:true,route:{provider:'fixture',model:'mock'}});
 await expect(consent(page)).toHaveCount(0);
});

test('progress connection loss is visible without redispatching a pending operation',async({page})=>{
 await open(page,{delayPreview:1700,progressFailure:true});await selectGit(page);await capture(page).click();
 await expect(page.getByRole('status').filter({hasText:/(?:采集|进度)连接暂时失联/})).toBeVisible();await expect(capture(page)).toBeDisabled();
 await expect(report(page)).toContainText('本地证据');expect((await stats(page)).calls.filter(x=>x.endpoint==='preview-start')).toHaveLength(1);expect((await stats(page)).modelCalls).toBe(0);
});

test('editing draft and failing a new capture preserve the previous export',async({page})=>{
 await open(page);await selectGit(page);await collect(page);await analyze(page);
 await page.getByRole('textbox',{name:'报告标题',exact:true}).fill('下一轮范围');
 await expect(report(page)).toContainText('模型报告 a');await expect(page.getByText(/报告.*(旧|变化|不同|过时)|旧报告/).first()).toBeVisible();
 await page.evaluate(()=>window.fixture.configure({failPreview:true}));await capture(page).click();
 await expect(page.getByRole('alert').filter({hasText:'fixture 采集失败'})).toBeVisible();await expect(report(page)).toContainText('模型报告 a');
 await expect(page.getByRole('button',{name:'下载 .md 文件'})).toBeEnabled();
});

test('failed model attempt requires fresh consent before paid retry',async({page})=>{
 await open(page);await selectGit(page);await collect(page);await route(page);
 await page.evaluate(()=>window.fixture.configure({failGenerate:true}));await consent(page).check();await generate(page).click();
 await expect(page.getByRole('alert').filter({hasText:'fixture 模型失败'})).toBeVisible();
 await expect(consent(page)).not.toBeChecked();await expect(generate(page)).toBeDisabled();expect((await stats(page)).modelCalls).toBe(1);
 await page.evaluate(()=>window.fixture.configure({failGenerate:false}));await consent(page).check();await generate(page).click();
 await expect(report(page)).toContainText('模型报告 a');expect((await stats(page)).modelCalls).toBe(2);
});

test('lost generate response recovers completed result without another model call',async({page})=>{
 await open(page,{failGenerateResponse:true});await selectGit(page);await collect(page);await route(page);await consent(page).check();await generate(page).click();
 await expect(report(page)).toContainText('模型报告 a');expect((await stats(page)).modelCalls).toBe(1);
 const calls=(await stats(page)).calls;expect(calls.filter(x=>x.endpoint==='generate')).toHaveLength(1);expect(paidReads(calls)).toHaveLength(1);
 expect(paidReads(calls)[0].payload.operationId).toBe(calls.find(x=>x.endpoint==='generate').payload.operationId);
});

test('pending lost response blocks duplicate generation and manual recovery is read only',async({page})=>{
 await open(page,{failGenerateResponse:true,resultPending:true});await selectGit(page);await collect(page);await route(page);await consent(page).check();await generate(page).click();
 const recover=page.getByRole('button',{name:'恢复已完成报告',exact:true});await expect(recover).toBeVisible();await expect(generate(page)).toBeDisabled();
 expect((await stats(page)).modelCalls).toBe(1);await recover.click();await expect(recover).toBeEnabled();await expect(generate(page)).toBeDisabled();
 await page.evaluate(()=>window.fixture.configure({resultPending:false}));await recover.click();await expect(report(page)).toContainText('模型报告 a');
 expect((await stats(page)).modelCalls).toBe(1);expect((await stats(page)).calls.filter(x=>x.endpoint==='generate')).toHaveLength(1);expect(paidReads((await stats(page)).calls)).toHaveLength(3);
});

test('pending recovery survives session switch and blocks duplicate work',async({page})=>{
 await open(page,{failGenerateResponse:true,resultPending:true});await selectGit(page);await collect(page);await route(page);
 await consent(page).check();await generate(page).click();
 const recover=page.getByRole('button',{name:'恢复已完成报告',exact:true});await expect(recover).toBeVisible();
 await page.getByRole('button',{name:'测试会话 B',exact:true}).click();await expect(recover).toHaveCount(0);
 await page.getByRole('button',{name:'测试会话 A',exact:true}).click();await expect(recover).toBeVisible();await expect(capture(page)).toBeDisabled();
 if(await generate(page).count())await expect(generate(page)).toBeDisabled();
 await page.evaluate(()=>window.fixture.configure({resultPending:false}));await recover.click();
 await expect(report(page)).toContainText('模型报告 a');expect((await stats(page)).modelCalls).toBe(1);expect((await stats(page)).calls.filter(x=>x.endpoint==='generate')).toHaveLength(1);
});

test('successful local recapture and subsequent analysis failure retain prior AI export',async({page})=>{
 await open(page);await selectGit(page);await collect(page);await analyze(page);
 await page.getByRole('textbox',{name:'报告标题',exact:true}).fill('下一次成功采集');await collect(page);
 await page.evaluate(()=>window.fixture.configure({failGenerate:true}));await route(page);await consent(page).check();await generate(page).click();
 await expect(page.getByRole('alert').filter({hasText:'fixture 模型失败'})).toBeVisible();
 await page.getByRole('button',{name:'查看上一份模型报告',exact:true}).click();await expect(report(page)).toContainText('模型报告 a');
 const pending=page.waitForEvent('download');await page.getByRole('button',{name:'下载 .md 文件'}).click();const download=await pending;
 expect(await readFile(await download.path(),'utf8')).toContain('模型报告 a');expect((await stats(page)).modelCalls).toBe(2);
});

test('clearing local evidence preserves previous model download and session restoration until explicit report clear',async({page})=>{
 await open(page);await selectGit(page);await collect(page);await analyze(page);
 await page.getByRole('textbox',{name:'报告标题',exact:true}).fill('下一次采集');await collect(page);
 await page.getByRole('button',{name:'清除证据结果',exact:true}).click();await expect(report(page)).toHaveCount(0);
 const view=page.getByRole('button',{name:'查看上一份模型报告',exact:true}),download=page.getByRole('button',{name:'下载上一份模型报告',exact:true});
 await expect(view).toBeVisible();await expect(download).toBeEnabled();
 const pending=page.waitForEvent('download');await download.click();const saved=await pending;
 expect(saved.suggestedFilename()).toMatch(/^release-report-/);expect(await readFile(await saved.path(),'utf8')).toContain('模型报告 a');
 await page.getByRole('button',{name:'测试会话 B',exact:true}).click();await expect(view).toHaveCount(0);await expect(report(page)).toHaveCount(0);
 await page.getByRole('button',{name:'测试会话 A',exact:true}).click();await expect(report(page)).toHaveCount(0);await expect(view).toBeVisible();await expect(download).toBeEnabled();await expect(consent(page)).not.toBeChecked();await expect(generate(page)).toBeDisabled();
 await view.click();await expect(report(page)).toContainText('模型报告 a');
 await page.getByRole('button',{name:'清除报告',exact:true}).click();await expect(report(page)).toHaveCount(0);await expect(view).toHaveCount(0);await expect(download).toHaveCount(0);
 await page.getByRole('button',{name:'测试会话 B',exact:true}).click();await page.getByRole('button',{name:'测试会话 A',exact:true}).click();
 await expect(report(page)).toHaveCount(0);await expect(view).toHaveCount(0);await expect(download).toHaveCount(0);
 const observed=await stats(page);expect(observed.modelCalls).toBe(1);expect(observed.calls.filter(call=>call.endpoint==='generate')).toHaveLength(1);
});

test('expired snapshot disables generation and allows recollection with consent reset',async({page})=>{
 await page.clock.install();await open(page,{ttl:60000});await selectGit(page);await collect(page);await route(page);await consent(page).check();await page.clock.fastForward(61000);
 await expect(page.getByText(/预览已过期|快照已过期/).first()).toBeVisible({timeout:6000});await expect(generate(page)).toBeDisabled();await workflow(page,['active','pending','pending']);
 expect((await stats(page)).modelCalls).toBe(0);await page.evaluate(()=>window.fixture.configure({ttl:600000}));
 await page.getByRole('button',{name:'重新采集',exact:true}).click();await expect(consent(page)).not.toBeChecked();await expect(generate(page)).toBeDisabled();
});

test('session switch isolates reports and never restores active preview or consent',async({page})=>{
 await open(page);await selectGit(page);await collect(page);await analyze(page);
 await page.getByRole('button',{name:'测试会话 B',exact:true}).click();await expect(page.locator('.cr-workspace')).toContainText('G:/fixture/b');
 await expect(report(page)).toHaveCount(0);await selectGit(page);await collect(page);await expect(report(page)).toContainText('本地证据 b');
 await page.getByRole('button',{name:'测试会话 A',exact:true}).click();await expect(report(page)).toContainText('模型报告 a');await expect(consent(page)).toHaveCount(0);
 const storage=await page.evaluate(()=>JSON.stringify({...localStorage}));expect(storage).not.toContain('模型报告');
});

test('cancelled delayed capture cannot overwrite a retained report',async({page})=>{
 await open(page);await selectGit(page);await collect(page);await analyze(page);
 await page.evaluate(()=>window.fixture.configure({delayPreview:500,ignoreAbort:true}));await capture(page).click();
 await page.getByRole('button',{name:'取消',exact:true}).click();await expect(page.getByText(/^执行已取消；已有报告已保留$/)).toBeVisible();
 await expect.poll(async()=>await page.evaluate(()=>window.fixture.getStats().settledPreviews)).toBe(2);
 await expect(report(page)).toContainText('模型报告 a');expect((await stats(page)).modelCalls).toBe(1);expect((await stats(page)).calls.filter(call=>call.endpoint==='preview-cancel')).toHaveLength(1);expect((await stats(page)).captureTasks.at(-1).status).toBe('stopped');
});

test('detached capture completes only in its owning workspace without restarting',async({page})=>{
 await open(page,{holdPreview:true});await selectGit(page);
 const title=page.getByRole('textbox',{name:'报告标题',exact:true});await title.fill('仅 A 的草稿');await capture(page).click();
 await expect.poll(async()=>(await stats(page)).captureTasks[0]?.status).toBe('pending');
 await page.getByRole('button',{name:'测试会话 B',exact:true}).click();await expect(title).toHaveValue('版本发布报告');
 await page.getByRole('button',{name:'切离发布报告',exact:true}).click();await expect(title).toHaveCount(0);
 await page.evaluate(()=>window.fixture.releasePreview());
 await expect.poll(async()=>(await stats(page)).captureTasks[0]?.status).toBe('completed');
 await page.getByRole('button',{name:'返回发布报告',exact:true}).click();await expect(report(page)).toHaveCount(0);
 await page.getByRole('button',{name:'测试会话 A',exact:true}).click();await expect(title).toHaveValue('仅 A 的草稿');
 await expect(report(page)).toContainText('本地证据 a 仅 A 的草稿');await expect(consent(page)).not.toBeChecked();
 const proof=await stats(page);expect(proof.calls.filter(call=>call.endpoint==='preview-start')).toHaveLength(1);
 expect(proof.calls.filter(call=>call.endpoint==='preview-cancel')).toHaveLength(0);expect(proof.modelCalls).toBe(0);
});

test('tab remount retains preview and plan settings but requires fresh model consent',async({page})=>{
 await open(page);await selectGit(page);await collect(page);await consent(page).check();
 await page.getByRole('button',{name:'切离发布报告',exact:true}).click();await expect(report(page)).toHaveCount(0);
 await page.getByRole('button',{name:'返回发布报告',exact:true}).click();await expect(report(page)).toContainText('本地证据 a');
 await expect(consent(page)).not.toBeChecked();await expect(generate(page)).toBeDisabled();
 const width=page.getByRole('combobox',{name:'模型并发路数'});await width.selectOption('3');
 await page.getByRole('button',{name:'测试会话 B',exact:true}).click();await expect(width).toHaveCount(0);
 const title=page.getByRole('textbox',{name:'报告标题',exact:true});await title.fill('仅 B 的草稿');
 await page.getByRole('button',{name:'测试会话 A',exact:true}).click();await expect(width).toHaveValue('3');await expect(title).toHaveValue('版本发布报告');
 await page.getByRole('button',{name:'测试会话 B',exact:true}).click();await expect(title).toHaveValue('仅 B 的草稿');
 const proof=await stats(page);expect(proof.calls.filter(call=>call.endpoint==='release-preview')).toHaveLength(0);expect(proof.modelCalls).toBe(0);
});

test('reopening the workspace with a new DSH session preserves its preview, task and result',async({page})=>{
 await open(page,{asyncGenerate:true,holdGenerate:true});await selectGit(page);
 const title=page.getByRole('textbox',{name:'报告标题',exact:true});await title.fill('同工作区原草稿');await collect(page);
 await consent(page).check();await page.getByRole('button',{name:'切离发布报告',exact:true}).click();
 await page.evaluate(()=>window.fixture.switchSession('a2'));
 await page.getByRole('button',{name:'返回发布报告',exact:true}).click();await expect(title).toHaveValue('同工作区原草稿');
 await expect(report(page)).toContainText('本地证据 a 同工作区原草稿');await expect(consent(page)).not.toBeChecked();
 await route(page);await consent(page).check();await generate(page).click();
 await expect(page.locator('.cr-progress')).toContainText('fixture analyzing');
 await page.getByRole('button',{name:'测试会话 B',exact:true}).click();await expect(report(page)).toHaveCount(0);
 await expect(page.getByRole('region',{name:'报告恢复'})).toHaveCount(0);
 await page.evaluate(()=>window.fixture.switchSession('a2'));await expect(page.locator('.cr-progress')).toContainText('fixture analyzing');
 await page.evaluate(()=>window.fixture.releaseGenerate());await expect(report(page)).toContainText('模型报告 a');
 await expect(page.getByText('G:/fixture/a/dsh-code-report-reports/report.md',{exact:true})).toBeVisible();
 const proof=await stats(page);expect(proof.modelCalls).toBe(1);
 expect(proof.calls.filter(call=>call.endpoint==='preview-start')).toHaveLength(1);
 for(const endpoint of ['analysis-plan','generate-start']){const calls=proof.calls.filter(call=>call.endpoint===endpoint);expect(calls).toHaveLength(1);expect(calls[0].payload.sessionId).toBe('a');}
 expect(paidReads(proof.calls).every(call=>call.payload.sessionId==='a')).toBe(true);
 expect(proof.calls.some(call=>call.payload.sessionId==='a2')).toBe(false);
});

test('no workspace and incompatible backend never dispatch collection or model',async({page})=>{
 await open(page,{noSession:true,runtimeMismatch:true});await expect(page.getByText('请先打开一个带工作目录的会话。')).toBeVisible();
 await page.getByRole('button',{name:'测试会话 A',exact:true}).click();
 await expect(page.getByRole('alert').filter({hasText:/界面与后台版本/}).first()).toBeVisible();
 expect((await stats(page)).calls.filter(x=>['discover','preview-start','generate'].includes(x.endpoint))).toHaveLength(0);expect((await stats(page)).modelCalls).toBe(0);
});
test('plugin version details are removed without an update button',async({page})=>{
 await open(page);
 await expect(page.getByText(/插件版本 ·/)).toHaveCount(0);
 await expect(page.getByRole('button',{name:'检查更新',exact:true,includeHidden:true})).toHaveCount(0);
 await expect.poll(async()=>(await stats(page)).calls.some(call=>call.endpoint==='runtime-info')).toBe(true);
});
async function startHeldAnalysis(page,options={}){
 await open(page,{holdGenerate:true,...options});await selectGit(page);await collect(page);await route(page);await consent(page).check();await generate(page).click();
 await expect.poll(async()=>(await stats(page)).modelCalls).toBe(1);await workflow(page,['complete','complete','active']);
}
async function assertPaidProof(page,{dispatches=1}={}){
 const value=await stats(page);expect(value.modelCalls).toBe(dispatches);expect(value.calls.filter(call=>call.endpoint==='generate')).toHaveLength(dispatches);
 const identifiers=value.calls.filter(call=>call.endpoint==='generate').map(call=>call.payload.operationId);expect(new Set(identifiers).size).toBe(identifiers.length);
 return value;
}
async function downloadCurrent(page){const pending=page.waitForEvent('download');await page.getByRole('button',{name:'下载证据清单 .md',exact:true}).click();const download=await pending;expect(download.suggestedFilename()).toMatch(/^captured-evidence-\d{4}-\d{2}-\d{2}[.]md$/);return readFile(await download.path(),'utf8');}

test('terminal paid completion and stopped proof clear a previously polled analyzing state',async({page})=>{
 for(const failGenerate of [false,true]){
  await startHeldAnalysis(page,{failGenerate});await expect(page.locator('.cr-progress')).toContainText('fixture analyzing');
  const before=await stats(page);const operationId=before.calls.find(call=>call.endpoint==='generate').payload.operationId;
  expect(before.calls.some(call=>call.endpoint==='progress'&&call.payload.operationId===operationId)).toBe(true);
  await page.evaluate(()=>window.fixture.releaseGenerate());
  if(failGenerate){const alert=page.getByRole('alert').filter({hasText:'fixture 模型失败'});await expect(alert).toHaveCount(1);await expect(alert).toBeVisible();const failure=page.getByRole('region',{name:'报告生成失败'});await expect(failure).toContainText('fixture 模型失败');await expect(failure.getByRole('progressbar')).toHaveCount(0);}
  else {await expect(report(page)).toContainText('模型报告 a');await expect(page.locator('.cr-progress')).toContainText('模型分析完成');}
  await expect(page.locator('.cr-progress')).not.toContainText('fixture analyzing');await expect(capture(page)).toBeEnabled();await assertPaidProof(page);
 }
});

test('a completed report stays current when returning to the unchanged draft',async({page})=>{
 await startHeldAnalysis(page);await expect(page.locator('.cr-progress')).toContainText('fixture analyzing');
 await page.evaluate(()=>window.fixture.releaseGenerate());await expect(report(page)).toContainText('模型报告 a');
 const stale=page.getByRole('status').filter({hasText:'已有报告与当前草稿可能不同，旧结果已保留'});await expect(stale).toHaveCount(0);
 await page.getByRole('button',{name:'测试会话 B',exact:true}).click();await expect(report(page)).toHaveCount(0);
 await page.getByRole('button',{name:'测试会话 A',exact:true}).click();await expect(report(page)).toContainText('模型报告 a');await expect(stale).toHaveCount(0);await assertPaidProof(page);
});

test('in-flight paid work survives Panel detach and late success returns only to original session',async({page})=>{
 await startHeldAnalysis(page);await page.getByRole('button',{name:'测试会话 B',exact:true}).click();
 await expect(page.locator('.cr-workspace')).toContainText('G:/fixture/b');await expect(report(page)).toHaveCount(0);
 await expect(capture(page)).toBeDisabled();await page.getByRole('button',{name:'切离发布报告',exact:true}).click();
 await page.evaluate(()=>window.fixture.releaseGenerate());
 await expect.poll(async()=>(await stats(page)).settledGenerations).toBe(1);
 await page.getByRole('button',{name:'返回发布报告',exact:true}).click();await expect(report(page)).toHaveCount(0);
 await page.getByRole('button',{name:'测试会话 A',exact:true}).click();
 await expect(report(page)).toContainText('模型报告 a');expect((await stats(page)).generateAborts).toBe(0);await assertPaidProof(page);
});

test('detached paid response loss retains same operation for read-only recovery',async({page})=>{
 await startHeldAnalysis(page,{failGenerateResponse:true});await page.getByRole('button',{name:'测试会话 B',exact:true}).click();await page.evaluate(()=>window.fixture.releaseGenerate());
 await expect.poll(async()=>(await stats(page)).settledGenerations).toBe(1);await expect(report(page)).toHaveCount(0);
 await page.getByRole('button',{name:'测试会话 A',exact:true}).click();
 const recovery=page.getByRole('button',{name:'恢复已完成报告',exact:true});
 if(await recovery.count())await recovery.click();await expect(report(page)).toContainText('模型报告 a');
 const proof=await assertPaidProof(page);expect(proof.generateAborts).toBe(0);const paid=proof.calls.find(call=>call.endpoint==='generate');const reads=paidReads(proof.calls);expect(reads.length).toBeGreaterThan(0);expect(reads.every(call=>call.payload.operationId===paid.payload.operationId&&call.payload.sessionId==='a')).toBe(true);
});

test('header force cancellation retains unknown identity and later completion restores without dispatch',async({page})=>{
 await startHeldAnalysis(page);const force=page.locator('.cr-header-actions').getByRole('button',{name:'强制取消',exact:true});await expect(force).toBeEnabled();await force.click();
 await expect(page.locator('.cr-header-actions').getByRole('button',{name:'重试强制取消',exact:true})).toBeEnabled();
 await expect.poll(async()=>(await stats(page)).calls.filter(call=>call.endpoint==='generate-cancel').length).toBe(1);
 await expect(page.getByRole('button',{name:'恢复已完成报告',exact:true})).toBeVisible();await expect(capture(page)).toBeDisabled();
 const before=await assertPaidProof(page);expect(before.generateAborts).toBe(1);const operation=before.calls.find(call=>call.endpoint==='generate').payload.operationId;
 await page.getByText('放弃恢复选项',{exact:true}).click();
 await page.getByRole('checkbox',{name:'我确认标记放弃恢复；未知任务屏障仍保留，不解锁新业务',exact:true}).check();await page.getByRole('button',{name:'放弃恢复',exact:true}).click();await expect(capture(page)).toBeDisabled();await expect(generate(page)).toBeDisabled();
 await page.getByRole('button',{name:'恢复已完成报告',exact:true}).click();await expect(capture(page)).toBeDisabled();
 await page.evaluate(()=>window.fixture.releaseGenerate());await expect.poll(async()=>(await stats(page)).settledGenerations).toBe(1);
 await page.getByRole('button',{name:'恢复已完成报告',exact:true}).click();await expect(report(page)).toContainText('模型报告 a');
 const after=await assertPaidProof(page);expect(paidReads(after.calls).every(call=>call.payload.operationId===operation)).toBe(true);
});

test('unknown paid work in A blocks collection and refs in B while downloads remain local',async({page})=>{
 await open(page);await selectGit(page);await collect(page);await analyze(page);await page.getByRole('button',{name:'保存配置',exact:true}).click();
 await page.getByRole('button',{name:'测试会话 B',exact:true}).click();await selectGit(page);await collect(page);await page.getByRole('button',{name:'保存配置',exact:true}).click();
 await page.getByRole('button',{name:'测试会话 A',exact:true}).click();await collect(page);await route(page);
 await page.evaluate(()=>window.fixture.configure({holdGenerate:true}));await consent(page).check();await generate(page).click();await expect.poll(async()=>(await stats(page)).modelCalls).toBe(2);
 await page.getByRole('button',{name:'取消模型任务',exact:true}).click();await expect(page.getByRole('button',{name:'恢复已完成报告',exact:true})).toBeVisible();
 await page.getByRole('button',{name:'测试会话 B',exact:true}).click();await expect(report(page)).toContainText('本地证据 b');await expect(capture(page)).toBeDisabled();
 await expect(page.getByRole('button',{name:'展开项目 1',exact:true})).toBeDisabled();await expect(page.getByRole('button',{name:/^读取(?:远端|本地)分支\/标签$/,includeHidden:true})).toHaveCount(0);
 const before=await stats(page);expect(await downloadCurrent(page)).toContain('本地证据 b');expect((await stats(page)).calls).toEqual(before.calls);
 await page.evaluate(()=>window.fixture.releaseGenerate());await expect.poll(async()=>(await stats(page)).settledGenerations).toBe(2);
 await page.getByRole('button',{name:'测试会话 A',exact:true}).click();await page.getByRole('button',{name:'恢复已完成报告',exact:true}).click();await expect(report(page)).toContainText('模型报告 a');await assertPaidProof(page,{dispatches:2});
});

test('a held refs request blocks collection until it completes',async({page})=>{
 await open(page,{holdRefs:true});await selectGit(page);
 await page.getByRole('button',{name:/^读取(?:远端|本地)分支\/标签$/}).click();await expect.poll(async()=>(await stats(page)).calls.filter(call=>call.endpoint==='refs').length).toBe(1);
 await expect(capture(page)).toBeDisabled();await assertPaidProof(page,{dispatches:0});
 await page.evaluate(()=>window.fixture.releaseRefs());await expect(page.getByText('已载入 3 个远端引用，在 A/B 输入中选择；此次查询观察值，采集时会重新获取。')).toBeVisible();await expect(capture(page)).toBeEnabled();
});

for(const width of [320,680,1280])test('viewport '+width+' supports long paths, 500 rows and keyboard selection',async({page},testInfo)=>{
 await page.setViewportSize({width,height:900});const errors=await open(page,{count:500});
 await expect(page.getByRole('checkbox',{name:/^纳入项目 [0-9]+$/})).toHaveCount(500);
 const search=page.getByRole('textbox',{name:'搜索项目路径',exact:true});await search.fill('project-499');
 const only=page.getByRole('checkbox',{name:'纳入项目 500',exact:true});await only.focus();await page.keyboard.press('Space');await expect(only).toBeChecked();
 await expandProject(page,500);await page.getByRole('combobox',{name:'GIT 分支 A 500',exact:true}).fill('main');await page.getByRole('combobox',{name:'GIT 分支 B 500',exact:true}).fill('release');
 const path=page.getByRole('textbox',{name:'项目路径 500',exact:true});await path.focus();await expect(path).toBeFocused();expect(await path.inputValue()).toContain('very-long-path');
 await expect(page.getByRole('button',{name:'开始执行 · 采集差异',exact:true})).toBeEnabled();
 const dimensions=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,viewport:innerWidth}));expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.viewport+2);
 const screenshot=testInfo.outputPath('viewport-'+width+'.png');await page.screenshot({path:screenshot});await testInfo.attach('viewport-'+width,{path:screenshot,contentType:'image/png'});expect(errors).toEqual([]);
});
