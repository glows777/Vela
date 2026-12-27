// From apps/desktop run `node test/reading-replay.mjs` on an idle desktop.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import electron from 'electron'
import { _electron } from 'playwright'

const dir = await mkdtemp(join(tmpdir(), 'reading-'))
const p95 = (values) =>
  values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]
const build = (source, ...args) =>
  execFileSync('bun', ['build', source, ...args, '--outdir', dir])
let app
try {
  execFileSync(
    'bunx',
    [
      '--no-install',
      'vite',
      'build',
      '--config',
      'vite.test-renderer.config.mjs',
      '--outDir',
      dir,
      '--mode',
      'production',
      '--logLevel',
      'error',
    ],
    {
      env: {
        ...process.env,
        VELA_TEST_ENTRY: 'test/reading-replay.tsx',
        VELA_TEST_NAME: 'reading-replay',
      },
    },
  )
  build(
    'src/main/runtime-stream-dispatcher.ts',
    '--target=node',
    '--format=cjs',
  )
  await writeFile(
    join(dir, 'index.html'),
    `<!DOCTYPE html><meta charset="utf-8"><link rel="stylesheet" href="reading-replay.css"><div id="root"></div><script>
 const integrated=location.search==='?app'
 if(!integrated)document.querySelector('#root').style.cssText='height:656px;display:flex;flex-direction:column'
 const listeners=new Set()
 window.receive=e=>{for(const listener of listeners)listener(e)}
 window.onDelta(window.receive)
 window.vela={onEvent:f=>{listeners.add(f);return ()=>listeners.delete(f)},settings:async()=>({theme:'light',chatTextSize:'default',model:'fixture/model',setup:{required:false},providers:[],pinnedWorkspaces:[],workspacePreferences:{},lark:{enabled:false,chats:[]}}),legacyProjects:async()=>[{channel:'local',id:'proj-read',name:'Reading',cwd:'/fixture/reading',hubSessionId:'fixture'}],channels:async()=>integrated?[{name:'local'}]:[],connection:async()=>({connected:true}),sessions:async()=>[{channel:'local',sessionId:'fixture',chatKind:'direct',chatId:null,projectId:'proj-read',isHub:true,requester:{id:'owner',name:'You'},state:'done',task:'Reading',engine:{driver:'codex'},updatedAt:'2026-12-01T00:00:00Z'}],branchInfo:async()=>({native:false,busy:false,leafId:null,canClone:true,entries:[]}),restoreUpdate:async()=>undefined,onUpdate:()=>()=>{},onUpdateSnapshot:()=>()=>{},update:async()=>({phase:'idle',version:'1',automatic:false})}
 </script><script src="reading-replay.js"></script>`,
  )
  await writeFile(
    join(dir, 'preload.cjs'),
    `const {contextBridge,ipcRenderer}=require('electron')
 contextBridge.exposeInMainWorld('ingress',input=>ipcRenderer.invoke('replay',input))
 contextBridge.exposeInMainWorld('onDelta',listener=>ipcRenderer.on('delta',(_,event)=>listener(event)))`,
  )
  await writeFile(
    join(dir, 'main.cjs'),
    `const {app,BrowserWindow,ipcMain}=require('electron')
 const {createSessionStreamDispatcher}=require('./runtime-stream-dispatcher.js')
 app.whenReady().then(()=>{const w=new BrowserWindow({width:1000,height:656,useContentSize:true,webPreferences:{preload:require('node:path').join(__dirname,'preload.cjs'),backgroundThrottling:false}})
 let seq=0
 const dispatcher=createSessionStreamDispatcher({isActive:()=>true,resolveChannel:async()=>'local',isLarkAuthorized:async()=>false,publish:e=>w.webContents.send('delta',e)})
 ipcMain.handle('replay',async(_,{chunks,mode,full,runId})=>{
 const start=performance.timeOrigin+performance.now()
 for(const [i,delta] of chunks.entries()){
 if(mode==='spaced'&&i){if(!full&&i===12)break;await new Promise(resolve=>setTimeout(resolve,8))}
 const rev=++seq
 dispatcher.applyLiveStatePatch({type:'live_turn_patch',sessionId:'fixture',baseRevision:rev-1,revision:rev,durableThroughSeq:0,patch:{kind:'deltas',runId,ops:[{kind:'text_delta',contentIndex:0,delta}]}},async()=>undefined)
 }
 await dispatcher.settle('fixture');return start})
 w.loadURL('about:blank')})`,
  )
  app = await _electron.launch({
    executablePath: electron,
    args: [`--user-data-dir=${join(dir, 'profile')}`, join(dir, 'main.cjs')],
    env: {
      HOME: dir,
      TMPDIR: dir,
      VELA_DIR: join(dir, 'data'),
      VELA_OFFLINE: '1',
      PATH: process.env.PATH,
    },
  })
  const page = await app.firstWindow()
  const errors = []
  page.on('pageerror', (e) => {
    errors.push(e)
    console.error(e)
  })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  for (const boundary of ['component', 'app']) {
    const url = pathToFileURL(join(dir, 'index.html'))
    if (boundary === 'app') url.search = '?app'
    await page.goto(url.href)
    if (boundary === 'app') {
      await page
        .getByLabel('Sidebar')
        .getByRole('button', { name: 'Reading Local', exact: true })
        .click()
      await page.locator('[data-tool-name]').last().waitFor()
    }
    const geometry = await page.evaluate(() => window.probe())
    console.log(boundary, geometry)
    if (boundary === 'app') assert.equal(geometry.tools, 418)
    for (const mode of ['burst', 'spaced']) {
      const runs = []
      for (let i = 0; i < 20; i++) {
        const r = await page.evaluate(
          ([mode, full]) => window.bench(mode, full),
          [mode, i === 0],
        )
        assert(
          r.paint > 0 && r.ok && (!r.full || r.equal !== false),
          JSON.stringify({ ...r, frames: r.frames.length }),
        )
        runs.push(r)
      }
      const {
        frames,
        frameProgress,
        hash,
        answerHash,
        answerCount,
        answerControls,
        syncRender,
        tail,
      } = runs[0]
      assert.equal(
        answerHash,
        '8b737ba9961f6774367a66296c96aed02a67f74cb61d714311567f40b798ce14',
      )
      assert.equal(answerCount, 622)
      assert.deepEqual(answerControls, {
        independentOfToolbar: true,
        changedRejected: true,
        missingRejected: true,
        missingCount: 621,
      })
      const paints = runs.map((r) => r.paint).toSorted((a, b) => a - b)
      const late = frames
        .map((frame, index) => ({
          frame,
          progress: frameProgress[index] ?? -1,
        }))
        .filter((item) => item.progress >= 2 / 3 && item.progress <= 1)
      const lateFrames = late
        .map((item) => item.frame)
        .toSorted((a, b) => a - b)
      console.log({
        boundary,
        mode,
        paintP95: p95(runs.map((r) => r.paint)),
        paintP50: paints[Math.floor(paints.length / 2)],
        paintMin: paints[0],
        paintMax: paints[paints.length - 1],
        frameP95: p95(frames),
        lateFrames: lateFrames.length,
        lateFrameP50: lateFrames.length
          ? lateFrames[Math.floor(lateFrames.length / 2)]
          : null,
        lateFrameP95: lateFrames.length ? p95(lateFrames) : null,
        lateFrameMax: lateFrames.length ? lateFrames.at(-1) : null,
        lateIntervals32: late
          .map((item, index) =>
            item.frame >= 32
              ? {
                  index,
                  progress: +item.progress.toFixed(3),
                  ms: +item.frame.toFixed(1),
                }
              : null,
          )
          .filter(Boolean),
        intervals: frames.length,
        syncRender,
        tail,
        hash,
        answerHash,
        answerCount,
        answerControls,
      })
    }
  }
  assert.deepEqual(errors, [])
} finally {
  try {
    await app?.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
