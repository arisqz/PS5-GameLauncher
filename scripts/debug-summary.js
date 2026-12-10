// Reads what debug mode recorded (Settings › System › Debug) and says where
// the time went. See src-tauri/src/debug.rs and renderer/js/debug.js.
//
//   node scripts/debug-summary.js                 newest session of the installed launcher
//   node scripts/debug-summary.js <folder>        newest session in a data or logs\debug folder
//   node scripts/debug-summary.js <session.jsonl> a session: hitches with their causes, stalls, CPU
//   node scripts/debug-summary.js <report.json>   a saved report (F8 / L3 + R3): its 30 seconds
//   node scripts/debug-summary.js <trace.json.gz> a Chromium trace: long tasks, slow frames, GPU work
//
//   --min <ms>   only hitches / tasks at least this long (default 20)

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const args = process.argv.slice(2);
const minAt = args.indexOf('--min');
const MIN = minAt >= 0 ? Number(args.splice(minAt, 2)[1]) : 20;
let target = args[0] || path.join(process.env.APPDATA || '', 'PS5 Game Launcher');

const s1 = (x) => (Math.round(x * 10) / 10).toFixed(1);
const clock = (t) => new Date(t).toLocaleTimeString('en-GB', { hour12: false }) + '.' + String(Math.floor(t % 1000)).padStart(3, '0');

function newest(dir, prefix) {
  const files = fs.readdirSync(dir).filter((f) => f.startsWith(prefix)).sort();
  return files.length ? path.join(dir, files[files.length - 1]) : null;
}

if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
  const logs = fs.existsSync(path.join(target, 'logs', 'debug')) ? path.join(target, 'logs', 'debug') : target;
  const f = newest(logs, 'session-');
  if (!f) {
    console.error(`No debug session in ${logs}. Turn on Settings › System › Debug Mode first.`);
    process.exit(1);
  }
  target = f;
}

/* ---------------- Hitches (session or report) ---------------- */

function describeHitch(h, natives) {
  const out = [];
  const loaf = (h.loaf || []).slice().sort((a, b) => b.ms - a.ms)[0];
  out.push(`${clock(h.t)}  ${s1(h.ms)} ms  [${h.page || h.src}] ${h.screen || ''}${h.focused === false ? ' (not focused)' : ''}`);
  if (h.input) out.push(`    last press: ${h.input.a}, ${h.input.ago} ms before`);
  if (loaf) {
    out.push(`    Chromium frame ${s1(loaf.ms)} ms: tasks/scripts ${s1(loaf.work)}, style+layout ${s1(loaf.styleLayout)}, paint ${s1(loaf.render)}`);
    for (const s of loaf.scripts.slice(0, 4)) out.push(`      ${s1(s.ms)} ms ${s.type || ''} ${s.inv || ''} ${s.fn} ${s.src}${s.forced ? ` (forced layout ${s.forced} ms)` : ''}`);
    if (!loaf.scripts.length && loaf.work > 15) out.push('      (no script: image decoding, garbage collection or other browser work on the main thread)');
  } else out.push('    no long main-thread frame: the time went in the compositor or GPU (raster, image upload, presenting) or the system');
  const near = (h.recent || []).filter((e) => e.t >= h.t - 600 && ['input', 'view', 'dialog', 'load', 'gc', 'msg', 'ipc', 'probe', 'event'].includes(e.k));
  if (near.length)
    out.push(
      '    just before: ' +
        near
          .slice(-8)
          .map((e) => `${e.k}${e.a ? ':' + e.a : ''}${e.ch ? ':' + e.ch : ''}${e.to ? ':' + e.to : ''}${e.p ? ':' + e.p : ''}${e.url ? ':' + e.url.split('?')[0].split('/').slice(-2).join('/') : ''}${e.ms ? `(${s1(e.ms)})` : ''}`)
          .join('  ')
    );
  // What the native side saw around it: main-thread stalls, slow requests, the CPU.
  const around = natives.filter((n) => n.t >= h.t - 1500 && n.t <= h.t + h.ms + 1100);
  const stalls = around.filter((n) => n.type === 'mainStall');
  if (stalls.length) out.push(`    launcher main thread stalled: ${stalls.map((n) => `${s1(n.ms)} ms`).join(', ')}`);
  const slow = around.filter((n) => n.type === 'ipc' && n.ms >= 8);
  if (slow.length) out.push(`    slow requests: ${slow.map((n) => `${n.ch} ${s1(n.ms)} ms`).join(', ')}`);
  const sample = around.filter((n) => n.type === 'sample').pop();
  if (sample) {
    const top = (sample.top || []).map((p) => `${p.name} ${s1(p.cpu)}%`).join(', ');
    const gtop = sample.gpu && sample.gpu.top.length ? `; GPU also used by ${sample.gpu.top.map((p) => `${p.name} ${s1(p.pct)}%`).join(', ')}` : '';
    out.push(`    that second: CPU launcher ${s1(sample.cpu.launcher)}%, whole PC ${s1(sample.cpu.system)}%${top ? ` (others: ${top})` : ''}; GPU 3D ${sample.gpu ? `${s1(sample.gpu.launcher)}% launcher, ${s1(sample.gpu.total3d)}% all` : '-'}${gtop}`);
    // Page faults (logs from 2026-12-08 on): memory coming back in after being paged out.
    // (WebView2's processes: the launcher's own sampler faults ~1500/s by itself.)
    const pf = (sample.procs || []).filter((p) => p.faults >= 500 && p.kind !== 'launcher' && p.kind !== 'syshelper.exe').map((p) => `${p.kind} ${p.faults}/s`);
    if (pf.length) out.push(`    page faults: ${pf.join(', ')}`);
    // Priority classes (logs from 2026-12-09 on): WebView2 runs its GPU process
    // above normal; the sleep lowers it and the wake should give it back.
    const pr = (sample.procs || []).filter((p) => p.prio && /^(gpu-process|renderer)/.test(p.kind)).map((p) => `${p.kind.split(' ')[0]} ${p.prio}`);
    if (pr.length) out.push(`    priority: ${pr.join(', ')}`);
  }
  return out.join('\n');
}

function summarizeRecords(L, label) {
  const natives = L.filter((l) => l.src === 'native');
  const start = L.find((l) => l.type === 'start' && l.info);
  console.log(`== ${label}`);
  if (start) console.log(`launcher ${start.info.version}, WebView2 ${start.info.webview2}, ${start.info.cpus} CPU threads; settings ${JSON.stringify(start.info.settings)}`);
  const ticks = L.filter((l) => l.type === 'tick');
  if (ticks.length) {
    const byPage = {};
    for (const t of ticks) (byPage[t.page || t.src] ||= []).push(t);
    for (const [p, list] of Object.entries(byPage)) {
      const fps = list.map((t) => t.fps).sort((a, b) => a - b);
      console.log(`${p}: ${list.length} s recorded, frame rate median ${fps[fps.length >> 1]}, worst second ${fps[0]}; seconds with a frame over ${MIN} ms: ${list.filter((t) => t.worst >= MIN).length}`);
    }
  }
  const hitches = L.filter((l) => l.type === 'hitch' && l.ms >= MIN);
  console.log(`\n${hitches.length} hitches of ${MIN} ms or more\n`);
  for (const h of hitches) console.log(describeHitch(h, natives) + '\n');
  const stalls = natives.filter((n) => n.type === 'mainStall');
  if (stalls.length) console.log(`launcher main-thread stalls (it hosts the windows; their input waits): ${stalls.map((n) => `${clock(n.t)} ${s1(n.ms)} ms`).join(', ')}`);
  const slow = natives.filter((n) => n.type === 'ipc' && n.ms >= 15 && !String(n.ch).startsWith('debug:'));
  if (slow.length) console.log(`slow requests: ${slow.map((n) => `${n.ch} ${s1(n.ms)} ms${n.bytes > 65536 ? ` (${Math.round(n.bytes / 1024)} KB)` : ''}`).join(', ')}`);
  const big = natives.filter((n) => n.type === 'emit' && n.bytes >= 65536);
  if (big.length) console.log(`big events to the pages: ${big.map((n) => `${n.ch} ${Math.round(n.bytes / 1024)} KB`).join(', ')}`);
  const samples = natives.filter((n) => n.type === 'sample');
  if (samples.length) {
    const busy = samples.filter((s) => s.cpu.system >= 60);
    console.log(`CPU: launcher median ${s1(samples.map((s) => s.cpu.launcher).sort((a, b) => a - b)[samples.length >> 1])}%; seconds with the whole PC over 60%: ${busy.length}`);
  }
  const other = natives.filter((n) => !['sample', 'ipc', 'emit', 'mainStall', 'start'].includes(n.type));
  if (other.length) console.log(`events: ${other.map((n) => `${clock(n.t)} ${n.type}${n.shown !== undefined ? (n.shown ? ' shown' : ' hidden') : ''}${n.focused !== undefined ? (n.focused ? ' focus' : ' blur') : ''}${n.asleep !== undefined ? (n.asleep ? ' asleep' : ' awake') : ''}${n.type === 'gameEco' ? (n.on ? ' on' : ' off') : ''}`).join(', ')}`);
}

/* ---------------- Chromium trace ---------------- */

function summarizeTrace(file) {
  const raw = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
  const ev = JSON.parse(raw).traceEvents;
  const names = new Map();
  for (const e of ev) if (e.ph === 'M' && e.name === 'thread_name') names.set(`${e.pid}:${e.tid}`, e.args.name);
  const GEN = /^(ThreadControllerImpl::RunTask|Edge_RunTask|RunTask|Scheduler::RunTask|RunNextTask|Graphics.Pipeline|ThreadPool_RunTask|GPUTask|CommandBufferStub::OnAsyncFlush|GpuChannel::ExecuteDeferredRequest|CommandBuffer::Flush|Scheduler::.*|CommandBufferService.*|BlinkScheduler_PerformMicrotaskCheckpoint|RunMicrotasks)$/;
  const by = new Map();
  for (const e of ev) {
    if (e.ph !== 'X') continue;
    const n = names.get(`${e.pid}:${e.tid}`) || '';
    if (!/CrRendererMain|CrGpuMain|CrBrowserMain|VizCompositorThread|Compositor$/.test(n)) continue;
    const k = `${n} (${e.pid})`;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(e);
  }
  console.log(`== ${path.basename(file)}: tasks of ${MIN} ms or more per thread, with what took the time`);
  for (const [k, list] of by) {
    const tops = list.filter((e) => e.dur >= MIN * 1000 && e.name === 'ThreadControllerImpl::RunTask');
    if (!tops.length) continue;
    console.log(`\n${k}: ${tops.length}`);
    for (const t of tops.slice(0, 20)) {
      const agg = new Map();
      for (const c of list) {
        if (c === t || c.ts < t.ts || c.ts + c.dur > t.ts + t.dur || c.dur < 1000 || GEN.test(c.name)) continue;
        const d = c.args && c.args.data;
        const key = c.name + (c.name === 'FunctionCall' && d ? ` ${d.functionName || '(anonymous)'} ${(d.url || '').split('/').pop()}:${d.lineNumber}` : '');
        agg.set(key, (agg.get(key) || 0) + c.dur);
      }
      const parts = [...agg].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([n, d]) => `${s1(d / 1000)} ${n}`).join(' | ');
      console.log(`  ${s1(t.dur / 1000)} ms  ${(t.args && t.args.src_func) || ''} :: ${parts}`);
    }
  }
  // Slow frames end to end (Chromium's PipelineReporter), and the GPU side during them.
  const open = new Map();
  const slow = [];
  for (const e of ev) {
    if (e.name !== 'PipelineReporter' || (e.ph !== 'b' && e.ph !== 'e')) continue;
    const key = `${e.pid}:${(e.id2 && e.id2.local) || e.id}`;
    if (e.ph === 'b') open.set(key, e.ts);
    else if (open.has(key)) {
      const ts = open.get(key);
      open.delete(key);
      if (e.ts - ts >= MIN * 1000) slow.push([ts, e.ts]);
    }
  }
  slow.sort((a, b) => a[0] - b[0]);
  const wins = [];
  for (const w of slow) if (wins.length && w[0] <= wins[wins.length - 1][1]) wins[wins.length - 1][1] = Math.max(wins[wins.length - 1][1], w[1]);
  else wins.push([...w]);
  console.log(`\n${wins.length} stretches of slow frames; the work in them:`);
  for (const [a, b] of wins.slice(0, 15)) {
    const agg = new Map();
    for (const [k, list] of by)
      for (const e of list) {
        if (e.ts + e.dur < a || e.ts > b || e.dur < 800 || GEN.test(e.name)) continue;
        const key = `${k.split(' ')[0]}: ${e.name}`;
        agg.set(key, (agg.get(key) || 0) + e.dur);
      }
    console.log(`  +${s1((b - a) / 1000)} ms: ` + [...agg].sort((x, y) => y[1] - x[1]).slice(0, 6).map(([n, d]) => `${s1(d / 1000)} ${n}`).join(' | '));
  }
  // The compositor (Viz) drawing frames: after a game, some frames took 11-20 ms
  // of its CPU with nothing traced inside (2026-12-08). Traces from 2026-12-09
  // on have gpu.dawn and skia.gpu: what the GPU process did during the slow
  // draws (new textures, shader compiles...) against during the others.
  const vizEntry = [...by].find(([k]) => k.startsWith('VizCompositorThread'));
  if (vizEntry) {
    const df = vizEntry[1].filter((e) => e.name === 'DirectRenderer::DrawFrame').sort((x, y) => x.ts - y.ts);
    const long = df.filter((e) => e.dur >= 5000);
    const cpu = long.reduce((t, e) => t + (e.tdur || 0), 0);
    console.log(`
Compositor: ${df.length} frames drawn, ${long.length} took 5 ms or more${long.length ? ` (${s1(long.reduce((t, e) => t + e.dur, 0) / long.length / 1000)} ms each on average, ${s1(cpu / long.length / 1000)} of it CPU)` : ''}`);
    if (long.length && df.length > long.length) {
      const pid = df[0].pid;
      const starts = df.map((e) => e.ts);
      const inLong = new Map();
      const inShort = new Map();
      for (const e of ev) {
        if (e.pid !== pid || !/dawn|skia/.test(e.cat || '') || (e.ph !== 'X' && e.ph !== 'I' && e.ph !== 'i')) continue;
        let lo = 0;
        let hi = starts.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (starts[mid] <= e.ts) lo = mid;
          else hi = mid - 1;
        }
        const f = df[lo];
        if (!f || e.ts < f.ts || e.ts > f.ts + f.dur) continue;
        const m = f.dur >= 5000 ? inLong : inShort;
        const name = names.get(`${e.pid}:${e.tid}`) === 'VizCompositorThread' ? e.name : `${e.name} (${names.get(`${e.pid}:${e.tid}`) || '?'})`;
        const v = m.get(name) || { n: 0, ms: 0 };
        v.n++;
        v.ms += (e.dur || 0) / 1000;
        m.set(name, v);
      }
      const rows = [...inLong].sort((x, y) => y[1].ms - x[1].ms || y[1].n - x[1].n).slice(0, 10);
      if (!rows.length) console.log('  (no gpu.dawn / skia.gpu events in this trace: recorded before 2026-12-09)');
      for (const [n, v] of rows) {
        const o = inShort.get(n);
        console.log(`  ${(v.n / long.length).toFixed(2)} per slow draw (${s1(v.ms / long.length)} ms), ${o ? (o.n / (df.length - long.length)).toFixed(2) : '0.00'} per other: ${n}`);
      }
    }
  }
}

/* ---------------- Go ---------------- */

if (/\.json\.gz$/.test(target)) summarizeTrace(target);
else if (/report-.*\.json$/.test(target)) {
  const r = JSON.parse(fs.readFileSync(target, 'utf8'));
  const page = r.page || {};
  // The report's hitches: frames over the limit, rebuilt as hitch records.
  const recs = [...(r.native || [])];
  for (const [t, ms] of page.frames || []) {
    if (ms < Math.max(MIN, page.limit || 0)) continue;
    const start = t;
    recs.push({ type: 'hitch', page: page.page, t: start, ms, screen: page.screen, loaf: (page.loaf || []).filter((l) => l.t < start + ms + 5 && l.t + l.ms > start - 5), recent: (page.events || []).filter((e) => e.t >= start - 3000 && e.t <= start + ms + 50) });
  }
  for (const t of page.ticks || []) recs.push(t);
  recs.sort((a, b) => a.t - b.t);
  summarizeRecords(recs, `${path.basename(target)} (${page.reason || ''} on ${page.screen || ''}${r.trace ? `; trace ${r.trace}` : ''})`);
} else {
  const L = fs.readFileSync(target, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  summarizeRecords(L, path.basename(target));
}
