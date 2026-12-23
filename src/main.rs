//! Offline acceptance tool. Only the fixture owns a process or a network socket.
//! No settings from the user's Codex profile are loaded into the fixture.
use std::{env, fs, io::{self, BufRead, BufReader, Read, Write},
    net::{TcpListener,TcpStream}, path::PathBuf, process::{Command,ExitCode,Stdio},
    time::{Duration,Instant,SystemTime,UNIX_EPOCH}, thread::sleep};
#[cfg(windows)] use std::os::windows::process::CommandExt;
type Outcome<T> = Result<T, Box<dyn std::error::Error>>;

struct Workspace(PathBuf);
impl Workspace {
    fn new() -> Outcome<Self> {
        let base=PathBuf::from(r"D:\temp");
        fs::create_dir_all(&base)?;
        let name=format!("NPL-check-{}-{}",std::process::id(),SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos());
        let path=base.canonicalize()?.join(name);
        fs::create_dir(&path)?;
        let w=Self(path);
        fs::create_dir(w.0.join("home"))?;
        fs::create_dir(w.0.join("work"))?;
        Ok(w)
    }
}
impl Drop for Workspace {
    fn drop(&mut self) {
        // Only the freshly-created, canonical, owned session folder.
        if self.0.file_name().is_some_and(|n|n.to_string_lossy().starts_with("NPL-check-"))
            && self.0.canonicalize().is_ok_and(|p|p==self.0) {
            for attempt in 0..20 {
                match fs::remove_dir_all(&self.0) {
                    Ok(())=>break,
                    Err(e) if e.kind()==io::ErrorKind::NotFound=>break,
                    Err(e) if attempt==19=>eprintln!("Temporary folder cleanup: {e}"),
                    Err(_)=>sleep(Duration::from_millis(100))
                }
            }
        }
    }
}
fn fixture_response(sock:TcpStream, step:usize) -> Outcome<bool>{
    // Windows may propagate the accept loop's nonblocking flag to a peer.
    sock.set_nonblocking(false)?;
    sock.set_read_timeout(Some(Duration::from_secs(4)))?;
    sock.set_write_timeout(Some(Duration::from_secs(4)))?;
    let mut reader=BufReader::new(sock);
    let mut request=String::new();
    reader.read_line(&mut request)?;
    let mut size=0;
    let mut auth=false;
    for _ in 0..128 {
        let mut h=String::new();
        reader.read_line(&mut h)?;
        if h.len()>16384{return Err("Oversize header".into())}
        if h.trim().is_empty(){break}
        if let Some((k,v))=h.split_once(':'){
            if k.eq_ignore_ascii_case("content-length"){size=v.trim().parse::<usize>()?;}
            if k.eq_ignore_ascii_case("authorization"){auth=v.trim()=="Bearer local-test-only";}
        }
    }
    if size>2_000_000{return Err("Oversize fixture".into())}
    let mut data=vec![0;size]; reader.read_exact(&mut data)?;
    let s=reader.get_mut();
    if !request.starts_with("POST /v1/responses ") || !auth {
        s.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")?;
        return Ok(false)
    }
    let req=String::from_utf8(data)?;
    if !req.contains("NPL_CASE_43") || !req.contains("gpt-6.3-astra"){return Err("Wrong conversation context".into());}
    let text=match step {
        1=>"设备离线",
        2 if req.contains("Predict the human user's likely next message") && req.contains("设备离线")=>r#"{\"suggestion\":\"翻译成英文。\"}"#,
        _=>return Err("Context missing or unexpected model request".into()),
    };
    let event=|name:&str,json:&str|format!("event: {name}\ndata: {{\"type\":\"{name}\",{json}}}\n\n");
    let item=format!(r#"{{"id":"msg_{step}","type":"message","role":"assistant","status":"completed","content":[{{"type":"output_text","text":"{text}","annotations":[]}}]}}"#);
    let payload=[
        event("response.created",&format!(r#""response":{{"id":"resp_{step}","status":"in_progress","output":[]}}"#)),
        event("response.output_item.added",&format!(r#""output_index":0,"item":{{"id":"msg_{step}","type":"message","role":"assistant","content":[]}}"#)),
        event("response.output_text.delta",&format!(r#""item_id":"msg_{step}","output_index":0,"content_index":0,"delta":"{text}""#)),
        event("response.output_item.done",&format!(r#""output_index":0,"item":{item}"#)),
        event("response.completed",&format!(r#""response":{{"id":"resp_{step}","model":"gpt-6.3-astra","status":"completed","output":[{item}],"usage":{{"input_tokens":30,"output_tokens":5,"total_tokens":35}}}}"#))
    ].concat();
    write!(s,"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",payload.len(),payload)?;
    s.flush()?;
    Ok(true)
}
fn check() -> Outcome<()> {
    let root=env::current_exe()?.parent().ok_or("Missing program path")?.to_owned();
    let dir=Workspace::new()?;
    let server=TcpListener::bind(("127.0.0.1",0))?;
    server.set_nonblocking(true)?;
    let address=server.local_addr()?;
    fs::write(dir.0.join("home/config.toml"),format!(r#"model = "gpt-6.3-astra"
model_provider = "lab"
model_reasoning_effort = "low"
project_doc_max_bytes = 0
web_search = "disabled"
[analytics]
enabled = false
[model_providers.lab]
name = "isolated-fixture"
base_url = "http://{address}/v1"
env_key = "NPL_LOOPBACK_TOKEN"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
stream_idle_timeout_ms = 10000
"#))?;
    let mut command=Command::new("node.exe");
    command.env_clear();
    for k in ["PATH","PATHEXT","SystemRoot","WINDIR","COMSPEC","SystemDrive","PROCESSOR_ARCHITECTURE","ProgramFiles","ProgramFiles(x86)"]{
        if let Some(value)=env::var_os(k){command.env(k,value);}
    }
    command.current_dir(dir.0.join("work")).env("CODEX_HOME",dir.0.join("home"))
        .env("TMP",&dir.0).env("TEMP",&dir.0).env("NPL_ISOLATED","yes").env("NO_PROXY","127.0.0.1,localhost")
        .env("NPL_LOOPBACK_TOKEN","local-test-only").arg(root.join("tests/roundtrip.mjs")).stdin(Stdio::null());
    #[cfg(windows)] command.creation_flags(0x08000000);
    let mut child=command.spawn()?;
    let mut count=0;
    let start=Instant::now();
    let outcome=(||->Outcome<()> {
        loop {
            if let Some(status)=child.try_wait()? {
                if !status.success()||count!=2{return Err(format!("fixture ended {status}; requests={count}").into());}
                return Ok(());
            }
            if start.elapsed()>Duration::from_secs(45){return Err("Fixture timeout".into())}
            match server.accept(){
                Ok((socket,_))=>if fixture_response(socket,count+1)?{count+=1;},
                Err(e) if e.kind()==io::ErrorKind::WouldBlock=>sleep(Duration::from_millis(10)),
                Err(e)=>return Err(e.into())
            }
        }
    })();
    if outcome.is_err(){let _=child.kill();let _=child.wait();}
    outcome?;
    println!("PASS: Codex App Server, mock provider, 2 requests, native service contract, no desktop UI");
    Ok(())
}
fn main()->ExitCode{
    if env::args().nth(1).as_deref()!=Some("--verify") {
        println!("NextPromptLab 0.9.3 | --verify: offline Cockpit native-service test only.");
        return ExitCode::SUCCESS
    }
    match check(){
        Ok(())=>ExitCode::SUCCESS,
        Err(e)=>{eprintln!("FAIL: {e}");ExitCode::FAILURE}
    }
}
