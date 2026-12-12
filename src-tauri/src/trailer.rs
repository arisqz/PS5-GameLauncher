//! Optional game trailers. Only bounded local MP4/WebM and validated YouTube IDs.
use crate::{launcher, library, setting, ytdlp};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{path::PathBuf, sync::{LazyLock,Mutex}};
use crate::util::send_to;
use tauri::AppHandle;

static JOB: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));
static ACTIVE: LazyLock<Mutex<String>> = LazyLock::new(||Mutex::new(String::new()));
fn current(request: &str) -> bool { ACTIVE.lock().unwrap().as_str() == request }
pub fn cancel(request: &str) { let mut a=ACTIVE.lock().unwrap(); if a.as_str()==request { a.clear(); } }
fn report(app:&AppHandle,request:&str,phase:&str,detail:Value) {
    if current(request) { send_to(app,"main","trailer:status",json!({"request":request,"phase":phase,"detail":detail})); }
}
fn stream_url(s:&str)->bool {
    tauri::Url::parse(s).is_ok_and(|u|u.scheme()=="https" && u.host_str().is_some_and(|h|h=="googlevideo.com" || h.ends_with(".googlevideo.com")))
}
const MAX: u64 = 500 * 1024 * 1024;
fn ffmpeg() -> Option<PathBuf> {
    let local = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.join("ffmpeg.exe")));
    local.filter(|p| p.is_file()).or_else(|| std::env::var_os("PATH").and_then(|v| std::env::split_paths(&v).map(|p| p.join("ffmpeg.exe")).find(|p| p.is_file())))
}
// Display scale alone does not reduce codec decode work. In the lighter
// modes play a separate, reusable H.264 copy; the original remains intact.
#[derive(Clone,Copy)]
struct PlaybackBudget { width:u64, height:u64, kbps:u64 }
const BALANCED_VIDEO:PlaybackBudget=PlaybackBudget{width:1280,height:720,kbps:2800};
const PERFORMANCE_VIDEO:PlaybackBudget=PlaybackBudget{width:960,height:540,kbps:1700};
fn playback_budget(app:&AppHandle,g:&Value)->Option<PlaybackBudget>{
    let global=setting(app,"performanceMode");
    match g["customProfile"]["performanceMode"].as_str().or_else(||global.as_str()) {
        Some("quality")=>None, Some("performance")=>Some(PERFORMANCE_VIDEO), _=>Some(BALANCED_VIDEO),
    }
}
fn optimized_name(key:&str,b:PlaybackBudget)->String{
    format!("{:x}.mp4",Sha256::digest(format!("playback-v20|{key}|{}|{}|{}",b.width,b.height,b.kbps).as_bytes()))
}
fn native_marker(proxy:&std::path::Path)->PathBuf{proxy.with_extension("native-v20.txt")}
fn cached_playback(file:&std::path::Path,key:&str,budget:Option<PlaybackBudget>,encoder:bool)->Option<PathBuf>{
    let safe=|p:&std::path::Path|std::fs::symlink_metadata(p).is_ok_and(|m|m.file_type().is_file()&&m.len()>0&&m.len()<=MAX);
    let file=file.to_path_buf();
    let Some(b)=budget else {return safe(&file).then_some(file)};
    let proxy=file.with_file_name(optimized_name(key,b));
    if safe(&proxy){return Some(proxy)}
    (safe(&file)&&(!encoder||native_marker(&proxy).is_file())).then_some(file)
}
fn easy_video(data:&Value,b:PlaybackBudget)->bool{
    let v=&data["streams"][0];
    let fps=|key:&str| v[key].as_str().and_then(|r|r.split_once('/')).and_then(|(a,d)|Some(a.parse::<f64>().ok()?/d.parse::<f64>().ok()?)).unwrap_or(f64::INFINITY);
    let bits=v["bit_rate"].as_str().or_else(||data["format"]["bit_rate"].as_str()).and_then(|r|r.parse::<u64>().ok()).unwrap_or(u64::MAX);
    v["codec_name"]=="h264"&&v["pix_fmt"]=="yuv420p"&&v["width"].as_u64().is_some_and(|w|w<=b.width)&&v["height"].as_u64().is_some_and(|h|h<=b.height)&&fps("avg_frame_rate")<=30.1&&fps("r_frame_rate")<=30.1&&bits<=b.kbps*1000
}
async fn optimized_playback(app:&AppHandle,g:&Value,file:&std::path::Path,key:&str,request:&str)->PathBuf{
    let original=file.to_path_buf();
    let encoder=ffmpeg();let budget=playback_budget(app,g);
    if let Some(path)=cached_playback(file,key,budget,encoder.is_some()){return path}
    let (Some(exe),Some(b))=(encoder,budget) else {return original};
    if busy(app)||!current(request){return original}
    let proxy=file.with_file_name(optimized_name(key,b));
    report(app,request,"analyzing",Value::Null);
    let probe=exe.with_file_name("ffprobe.exe");
    if probe.is_file(){
        let mut cmd=tokio::process::Command::new(probe);
        cmd.creation_flags(0x0800_4000).kill_on_drop(true).args(["-v","error","-select_streams","v:0","-show_entries","stream=codec_name,pix_fmt,width,height,avg_frame_rate,r_frame_rate,bit_rate:format=bit_rate","-of","json","-i"]).arg(file);
        if let Ok(Ok(o))=tokio::time::timeout(std::time::Duration::from_secs(8),cmd.output()).await {
            if o.status.success()&&serde_json::from_slice::<Value>(&o.stdout).is_ok_and(|data|easy_video(&data,b)) {
                let _=tokio::fs::write(native_marker(&proxy),"native").await;return original
            }
        }
    }
    if busy(app)||!current(request){return original}
    let tmp=proxy.with_extension("working.mp4");
    let _=tokio::fs::remove_file(&tmp).await;
    let filter=format!("fps='min(30,source_fps)',scale=w='min({},iw)':h='min({},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",b.width,b.height);
    let rate=format!("{}k",b.kbps);let buffer=format!("{}k",b.kbps/2);
    let mut cmd=tokio::process::Command::new(exe);
    cmd.creation_flags(0x0800_4000).kill_on_drop(true)
        .args(["-hide_banner","-loglevel","error","-nostdin","-y","-protocol_whitelist","file,pipe","-threads","1","-i"]).arg(file)
        .args(["-map","0:v:0","-map","0:a:0?","-sn","-dn","-map_metadata","-1","-filter_threads","1","-vf"]).arg(filter)
        .args(["-c:v","libx264","-threads","2","-preset","ultrafast","-tune","fastdecode","-pix_fmt","yuv420p","-crf","23","-maxrate"]).arg(rate).arg("-bufsize").arg(buffer)
        .args(["-x264-params","vbv-init=0.25","-g","60","-c:a","aac","-b:a","128k","-ac","2","-movflags","+faststart"]).arg(&tmp);
    let done=tokio::select! {
        r=tokio::time::timeout(std::time::Duration::from_secs(245),cmd.status())=>matches!(r,Ok(Ok(status)) if status.success()),
        _=async{loop{tokio::time::sleep(std::time::Duration::from_millis(200)).await;if busy(app)||!current(request){break;}}}=>false,
    };
    let active=!busy(app)&&current(request);
    if active&&done&&usable(&tmp)&&tokio::fs::rename(&tmp,&proxy).await.is_ok(){return proxy}
    let _=tokio::fs::remove_file(&tmp).await;
    if active {let _=tokio::fs::write(native_marker(&proxy),"fallback").await;}
    original
}
fn playback_result(path:&std::path::Path,start:f64)->Value{
    json!({"url":format!("app://art/custom-trailers/{}",path.file_name().unwrap_or_default().to_string_lossy()),"autoStart":start})
}
// Inspect only the opening seconds; save the result beside the cached video.
async fn black_start(app: &AppHandle, file: &std::path::Path,request:&str) -> f64 {
    if setting(app,"trailerSkipBlack") == false || busy(app) || !current(request) { return 0.0; }
    let meta = file.with_extension("black-v1.txt");
    if let Ok(s) = tokio::fs::read_to_string(&meta).await { if let Ok(v) = s.trim().parse::<f64>() { return v.clamp(0.0,12.0); } }
    let Some(exe) = ffmpeg() else { return 0.0; };
    let mut cmd = tokio::process::Command::new(exe);
    cmd.creation_flags(0x0800_0000).kill_on_drop(true).args(["-hide_banner","-nostdin","-threads","1","-i"]).arg(file).args(["-t","12","-an","-filter_threads","1","-vf","scale=160:90,blackdetect=d=0.15:pix_th=0.10:pic_th=0.98","-f","null","-"]);
    let out = tokio::select! {
        r = tokio::time::timeout(std::time::Duration::from_secs(25),cmd.output()) => match r { Ok(Ok(o)) if o.status.success() => o, _ => return 0.0 },
        _ = async { loop { tokio::time::sleep(std::time::Duration::from_millis(250)).await; if busy(app) || !current(request) { break; } } } => return 0.0,
    };
    let stderr=String::from_utf8_lossy(&out.stderr);
    let re=regex::Regex::new(r"black_start:([0-9.]+) black_end:([0-9.]+)").unwrap();
    let mut start=0.0_f64;
    for c in re.captures_iter(&stderr) { let a=c[1].parse::<f64>().unwrap_or(999.0); let b=c[2].parse::<f64>().unwrap_or(0.0); if a <= 0.25 && b < 11.95 { start=(b+0.05).clamp(0.0,12.0); break; } }
    let _=tokio::fs::write(&meta,start.to_string()).await;
    start
}
fn valid_id(s: &str) -> bool { s.len() == 11 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') }
pub fn sanitize(v: &Value) -> Option<Value> {
    match v["mode"].as_str()? {
        "off" => Some(json!({"mode":"off"})),
        "youtube" => { let id = v["id"].as_str()?; valid_id(id).then(|| json!({"mode":"youtube","id":id})) },
        "file" => { let p = v["path"].as_str()?; let ext = std::path::Path::new(p).extension()?.to_str()?.to_ascii_lowercase(); (["mp4","webm"].contains(&ext.as_str()) && p.len() < 2048).then(|| json!({"mode":"file","path":p})) },
        _ => None,
    }
}
fn usable(p: &std::path::Path) -> bool { p.metadata().is_ok_and(|m| m.is_file() && m.len() > 0 && m.len() <= MAX) }
fn busy(app: &AppHandle) -> bool {
    setting(app,"maxPerformance") == true || (setting(app,"gameResourceSaving") != false && !launcher(app).monitor.is_empty())
}
// Drop the yt-dlp child if a game starts; ytdlp::run uses kill_on_drop.
async fn run_idle(app: &AppHandle, request:&str, args: &[String], timeout: u64) -> Result<String,String> {
    if busy(app) || !current(request) { return Err("Trailer request cancelled.".into()); }
    let progress = |line:&str| {
        if let Some(p)=line.strip_prefix("PS5GL_PROGRESS:").and_then(|s|s.trim().trim_end_matches('%').trim().parse::<f64>().ok()) {
            report(app,request,"download",json!(p.clamp(0.0,100.0)));
        }
    };
    tokio::select! {
        r = ytdlp::run_progress(app,args,timeout,None,Some(&progress)) => r,
        _ = async { loop { tokio::time::sleep(std::time::Duration::from_millis(200)).await; if busy(app) || !current(request) { break; } } } => Err("Trailer request cancelled.".into()),
    }
}
pub async fn find(app: &AppHandle, id: &str, request:&str) -> Result<Value,String> {
    if request.is_empty() || request.len()>100 {return Err("Invalid trailer request".into())}
    *ACTIVE.lock().unwrap()=request.to_string();
    report(app,request,"waiting",Value::Null);
    let _guard=JOB.lock().await;
    if !current(request) {return Err("Trailer request cancelled.".into())}
    let Some(g)=library::find(app,id) else {return Ok(Value::Null)};
    let c=&g["trailer"];
    let mode=c["mode"].as_str().unwrap_or("auto");
    if mode=="off" || setting(app,"trailerEnabled")==false || (mode=="auto" && setting(app,"trailerAuto")==false) {return Ok(Value::Null)}
    let (key,ext)=cache_key(app,&g).ok_or("Invalid trailer configuration.")?;
    let dir=cache_dir(app)?;
    tokio::fs::create_dir_all(&dir).await.map_err(|e|e.to_string())?;
    let file=dir.join(format!("{key}.{ext}"));
    let quality=trailer_quality(app,&g);
    // Drop obsolete versions even if the new download is not available yet.
    let _=prune_obsolete(app);
    if usable(&file) {
        let path=optimized_playback(app,&g,&file,&key,request).await;
        if !current(request){return Err("Trailer request cancelled.".into())}
        return Ok(playback_result(&path,black_start(app,&path,request).await));
    }
    if busy(app) { return Ok(Value::Null); }
    let pending=dir.join(format!("{key}.pending"));
    let _=tokio::fs::remove_dir_all(&pending).await;
    tokio::fs::create_dir_all(&pending).await.map_err(|e|e.to_string())?;
    let tmp=pending.join(format!("video.{ext}"));
    let result: Result<(),String> = async { if mode=="file" {
        let src=PathBuf::from(c["path"].as_str().unwrap_or(""));
        if !usable(&src) {return Err("Choose an MP4 or WebM under 500 MB.".into())}
        tokio::fs::copy(src,&tmp).await.map(|_|()).map_err(|e|e.to_string())
    } else {
        if !launcher(app).ytdlp.installed() {return Err("yt-dlp isn’t installed.".into())}
        let (video, auto_height) = if mode=="youtube" {
            (c["id"].as_str().filter(|s|valid_id(s)).map(str::to_string), None)
        } else {
            let name=g["name"].as_str().unwrap_or("");
            let q=format!("ytsearch12:{} official game trailer",name.chars().take(150).collect::<String>());
            report(app,request,"searching",Value::Null);
            let out=run_idle(app,request,&["--flat-playlist".into(),"-J".into(),q],45000).await?;
            let data:Value=serde_json::from_str(&out).map_err(|e|e.to_string())?;
            let clean=|title:&str| !["reaction","fan made","fan-made","subbed","subtitles","subtitle","altyaz","captioned","trailer breakdown","dubbed","walkthrough","compilation","reaction"," türkçe"," español"," vostfr"," legendado","字幕"].iter().any(|s|title.contains(*s));
            let mut candidates:Vec<(i32,String)>=data["entries"].as_array().into_iter().flatten().filter_map(|v|{
                let title=v["title"].as_str()?.to_lowercase(); let id=v["id"].as_str()?;
                let duration=v["duration"].as_f64().unwrap_or(0.0);
                if !valid_id(id)||!title.contains("trailer")||!clean(&title)||!(15.0..=300.0).contains(&duration){return None}
                let score=(if title.contains(&name.to_lowercase()){4}else{0})+(if title.contains("official"){2}else{0});
                Some((score,id.to_string()))
            }).collect();
            candidates.sort_by(|a,b|b.0.cmp(&a.0));
            let mut best:Option<(u64,i32,String)>=None;
            for (score,id) in candidates.into_iter().take(6) {
                let watch=format!("https://www.youtube.com/watch?v={id}");
                let args=vec!["--no-playlist".into(),"--skip-download".into(),"--socket-timeout".into(),"10".into(),"-J".into(),watch];
                let Ok(out)=run_idle(app,request,&args,22000).await else {if !current(request)||busy(app){return Err("Trailer request cancelled.".into())}continue};
                let Ok(meta)=serde_json::from_str::<Value>(&out) else {continue};
                if !clean(&meta["title"].as_str().unwrap_or("").to_lowercase()){continue}
                let heights:Vec<u64>=meta["formats"].as_array().into_iter().flatten().filter(|f|f["vcodec"].as_str().is_some_and(|s|s!="none") && f["ext"]=="mp4" && f["has_drm"]!=true && (ffmpeg().is_some()||f["acodec"].as_str().is_some_and(|s|s!="none"))).filter_map(|f|f["height"].as_u64()).collect();
                let tier=[2160,1440,1080].into_iter().find(|h|heights.contains(h)).unwrap_or(0);
                if tier>0 && best.as_ref().is_none_or(|(h,s,_)| (tier,score)>(*h,*s)){best=Some((tier,score,id));}
                if best.as_ref().is_some_and(|(h,_,_)|*h==2160){break}
            }
            match best {Some((h,_,id))=>(Some(id),Some(h)),None=>return Err("No high-quality trailer found (1080p minimum).".into())}
        };
        let Some(video)=video else {return Err("No matching trailer found.".into())};
        let height = auto_height.unwrap_or(match quality.as_str() { Some("360")=>360, Some("480")=>480, Some("720")=>720, Some("1440")=>1440, Some("2160")=>2160, Some("best")=>4320, _=>1080 });
        let watch=format!("https://www.youtube.com/watch?v={video}");
        // A browser-compatible combined preview can start while the full-quality file downloads.
        // No remote navigation or script access, only an allowlisted HTTPS media URL.
        if mode!="auto" && setting(app,"trailerInstantPreview") == true {
            report(app,request,"preview",Value::Null);
            let preview_height=height.min(720);
            let preview_args=vec!["--no-playlist".into(),"--socket-timeout".into(),"10".into(),"--match-filter".into(),"duration <= 300".into(),"-f".into(),format!("b[ext=mp4][vcodec^=avc1][height<={preview_height}]"),"-g".into(),watch.clone()];
            if let Ok(out)=run_idle(app,request,&preview_args,18000).await {
                if let Some(s)=out.lines().map(str::trim).find(|s|stream_url(s)) { report(app,request,"stream",json!(s)); }
            }
        }
        let ff=ffmpeg();
        let format=if mode=="auto" {
            if ff.is_some(){format!("bv[ext=mp4][height={height}]+ba[ext=m4a]/b[ext=mp4][height={height}]")}else{format!("b[ext=mp4][height={height}]")}
        } else if ff.is_some() {format!("bv[ext=mp4][height<={height}]+ba[ext=m4a]/b[ext=mp4][height<={height}]")}else{format!("b[ext=mp4][height<={height}]")};
        let mut args:Vec<String>=vec!["--no-playlist".into(),"--no-write-subs".into(),"--no-write-auto-subs".into(),"--no-embed-subs".into(),"--newline".into(),"--progress".into(),"--progress-delta".into(),"0.5".into(),"--progress-template".into(),"download:PS5GL_PROGRESS:%(progress._percent_str)s".into(),"--socket-timeout".into(),"20".into(),"--max-filesize".into(),"500M".into(),"--match-filter".into(),"duration <= 300".into(),"-S".into(),format!("res:{height},fps,vcodec:h264"),"-f".into(),format,"--merge-output-format".into(),"mp4".into(),"-o".into(),tmp.to_string_lossy().into_owned()];
        if let Some(p)=ff { args.extend(["--ffmpeg-location".into(),p.to_string_lossy().into_owned()]); }
        args.push(watch);
        report(app,request,"download",Value::Null);
        run_idle(app,request,&args,420000).await.map(|_|())
    } }.await;
    if let Err(e)=result {let _=tokio::fs::remove_dir_all(&pending).await; return Err(e)}
    if !usable(&tmp) {let _=tokio::fs::remove_dir_all(&pending).await;return Err("Trailer file is empty or exceeds 500 MB.".into())}
    tokio::fs::rename(&tmp,&file).await.map_err(|e|e.to_string())?;
    let _=tokio::fs::remove_dir_all(&pending).await;
    let _=prune_obsolete(app);
    report(app,request,"analyzing",Value::Null);
    let path=optimized_playback(app,&g,&file,&key,request).await;
    if !current(request){return Err("Trailer request cancelled.".into())}
    Ok(playback_result(&path,black_start(app,&path,request).await))
}

// Rev8: cache operations only accept the generated hash filenames, never paths
// from the renderer. The download mutex excludes concurrent writers/deleters.
fn cache_name(name: &str) -> bool {
    let Some((stem,ext))=name.split_once('.') else {return false};
    stem.len()==64 && stem.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) && matches!(ext,"mp4"|"webm")
}
fn cache_dir(app:&AppHandle)->Result<PathBuf,String>{
    let dir=launcher(app).dirs.art.join("custom-trailers");
    match std::fs::symlink_metadata(&dir){
        Ok(m) if !m.is_dir() || m.file_type().is_symlink()=>Err("Invalid trailer cache directory.".into()),
        Ok(_)=>Ok(dir),
        Err(e) if e.kind()==std::io::ErrorKind::NotFound=>Ok(dir),
        Err(e)=>Err(e.to_string()),
    }
}
fn cache_files(dir:&std::path::Path)->Result<Vec<(String,u64)>,String>{
    let rd=match std::fs::read_dir(dir){Ok(r)=>r,Err(e) if e.kind()==std::io::ErrorKind::NotFound=>return Ok(vec![]),Err(e)=>return Err(e.to_string())};
    let mut result=Vec::new();
    for ent in rd.flatten(){let name=ent.file_name().to_string_lossy().into_owned();if !cache_name(&name){continue}if let Ok(m)=std::fs::symlink_metadata(ent.path()){if m.file_type().is_file(){result.push((name,m.len()));}}}
    Ok(result)
}
fn trailer_quality(app:&AppHandle,g:&Value)->Value {
    match g["trailer"]["mode"].as_str().unwrap_or("auto") {
        "auto"=>json!("best"),"file"=>Value::Null,
        _=>if g["customProfile"]["trailerQuality"].is_string(){g["customProfile"]["trailerQuality"].clone()}else{setting(app,"trailerQuality")}
    }
}
fn cache_key(app:&AppHandle,g:&Value)->Option<(String,&'static str)> {
    let id=g["id"].as_str()?;let c=&g["trailer"];let mode=c["mode"].as_str().unwrap_or("auto");
    if mode=="off"{return None}
    // Keep matching existing manual downloads; revalidate automatic ones under the new quality policy.
    let version=if mode=="auto"{"v9"}else{"v3"};
    let quality=trailer_quality(app,g);
    let key=format!("{:x}",Sha256::digest(format!("{version}|{}|{}|{}|{}|{}",id,g["name"],c,quality,g["trailerRevision"]).as_bytes()));
    let ext=if mode=="file"&&c["path"].as_str().unwrap_or("").to_ascii_lowercase().ends_with(".webm"){"webm"}else{"mp4"};
    Some((key,ext))
}
fn current_names(app:&AppHandle)->std::collections::HashMap<String,String>{
    let mut names=std::collections::HashMap::new();
    for g in library::games(app) {
        let Some((key,ext))=cache_key(app,&g) else {continue};
        let name=g["name"].as_str().unwrap_or("").to_string();
        names.insert(format!("{key}.{ext}"),name.clone());
        for b in [BALANCED_VIDEO,PERFORMANCE_VIDEO] {names.insert(optimized_name(&key,b),name.clone());}
    }
    names
}
// Called only while holding JOB. Never touches original files outside the cache.
fn prune_obsolete(app:&AppHandle)->Result<bool,String>{
    let dir=cache_dir(app)?;let keep=current_names(app);
    let originals:Vec<_>=library::games(app).iter().filter_map(|g|{
        if g["trailer"]["mode"]=="file"{std::fs::canonicalize(g["trailer"]["path"].as_str()?).ok()}else{None}
    }).collect();
    let mut retry=false;
    for (name,_) in cache_files(&dir)?{
        if keep.contains_key(&name){continue}
        let p=dir.join(name);
        if std::fs::canonicalize(&p).ok().is_some_and(|p|originals.contains(&p)){continue}
        if std::fs::remove_file(&p).is_ok(){let _=std::fs::remove_file(p.with_extension("black-v1.txt"));let _=std::fs::remove_file(p.with_extension("native-v20.txt"));}else{retry=true;}
    }
    // Markers are small, but remove those whose corresponding playback key
    // no longer exists so repeated artwork/profile changes do not accumulate.
    if let Ok(list)=std::fs::read_dir(&dir){
        for entry in list.flatten(){
            let name=entry.file_name().to_string_lossy().into_owned();
            if let Some(base)=name.strip_suffix(".native-v20.txt"){
                let key=format!("{base}.mp4");
                if cache_name(&key)&&!keep.contains_key(&key){let _=std::fs::remove_file(entry.path());}
            }
        }
    }
    Ok(retry)
}
// A playing video can be temporarily locked by WebView2 on Windows. Retry after release.
pub fn schedule_cleanup(app:&AppHandle){
    let app=app.clone();
    tauri::async_runtime::spawn(async move{
        for _ in 0..5{
            tokio::time::sleep(std::time::Duration::from_millis(900)).await;
            let retry={let _guard=JOB.lock().await;prune_obsolete(&app).unwrap_or(false)};
            if !retry{break}
        }
    });
}
// Rev10: inventory of CURRENT cached trailers, without waiting for an active download.
pub fn cached(app:&AppHandle)->Result<Value,String>{
    let dir=cache_dir(app)?;
    let encoder=ffmpeg().is_some();
    let entries:Vec<Value>=library::games(app).iter().filter_map(|g|{
        let (key,ext)=cache_key(app,g)?;
        let original=dir.join(format!("{key}.{ext}"));
        let file=cached_playback(&original,&key,playback_budget(app,g),encoder)?;
        let start=std::fs::read_to_string(file.with_extension("black-v1.txt")).ok().and_then(|s|s.trim().parse::<f64>().ok()).filter(|n|n.is_finite()).unwrap_or(0.0).clamp(0.0,12.0);
        let mut out=playback_result(&file,start);out["id"]=g["id"].clone();Some(out)
    }).collect();
    Ok(json!(entries))
}
pub fn cache_list(app:&AppHandle)->Result<Value,String>{
    let dir=cache_dir(app)?;let mut files=cache_files(&dir)?;
    let names=current_names(app);
    files.sort_by(|a,b|b.1.cmp(&a.1));let total=files.iter().map(|x|x.1).sum::<u64>();
    Ok(json!({"total":total,"files":files.into_iter().map(|(key,bytes)|json!({"name":names.get(&key),"key":key,"bytes":bytes})).collect::<Vec<_>>()}))
}
pub async fn cache_delete(app:&AppHandle,key:Option<String>)->Result<Value,String>{
    if key.as_ref().is_some_and(|k|!cache_name(k)){return Err("Invalid cached trailer.".into())}
    let _guard=JOB.try_lock().map_err(|_|"Trailer cache is busy. Try again shortly.".to_string())?;
    let dir=cache_dir(app)?;let mut bytes=0_u64;let mut removed=0_u64;let mut skipped=0_u64;
    for (name,len) in cache_files(&dir)?{if key.as_ref().is_some_and(|k|k!=&name){continue}let p=dir.join(&name);if std::fs::remove_file(&p).is_ok(){bytes=bytes.saturating_add(len);removed+=1;let _=std::fs::remove_file(p.with_extension("black-v1.txt"));let _=std::fs::remove_file(p.with_extension("native-v20.txt"));}else{skipped+=1;}}
    Ok(json!({"bytes":bytes,"removed":removed,"skipped":skipped}))
}
