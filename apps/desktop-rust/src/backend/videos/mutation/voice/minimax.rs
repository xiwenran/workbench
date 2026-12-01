use super::*;
use crate::media::video::Tools;
use std::process::{Child, Command, Stdio};

pub(super) const RATE: u32 = 32_000;
pub(super) const VOICE: &str = "xili_preview_a2a50a63989d4c88_turbo";
const CLIP_BYTES: usize = RATE as usize * 2 * 120;
const FILM_BYTES: usize = RATE as usize * 2 * 3600;
const RESPONSE_BYTES: usize = 40 * 1024 * 1024;
const CACHE_INVALID: Failure = (StatusCode::CONFLICT, "配音缓存校验失败，请核对原文件。");

pub(super) fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(super) fn directory(root: &Path, relative: &str) -> Result<PathBuf, Failure> {
    open_directory(root)?;
    let mut current = root.to_owned();
    for part in relative.split('/') {
        let next = current.join(part);
        match fs::create_dir(&next) {
            Ok(()) => sync_folder(&current)?,
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err(WRITE_FAILED),
        }
        open_directory(&next)?;
        current = next;
    }
    Ok(current)
}

fn sync_folder(root: &Path) -> Result<(), Failure> {
    open_directory(root)?;
    #[cfg(unix)]
    File::open(root)
        .and_then(|file| file.sync_all())
        .map_err(|_| WRITE_FAILED)?;
    Ok(())
}

pub(super) fn read_json(root: &Path, name: &str) -> Result<Option<Value>, Failure> {
    match open_file(root, name) {
        Ok(file) => serde_json::from_reader(io::BufReader::new(file.take(64 * 1024)))
            .map(Some)
            .map_err(|_| INVALID),
        Err(MISSING) => Ok(None),
        Err(error) => Err(error),
    }
}

pub(super) fn write_json(root: &Path, name: &str, value: &Value) -> Result<(), Failure> {
    open_directory(root)?;
    if let Err(err) = open_file(root, name) {
        if err != MISSING {
            return Err(err);
        }
    }
    crate::workspace::write_json(&root.join(name), value).map_err(|_| WRITE_FAILED)?;
    sync_folder(root)
}

pub(super) fn assert_settled(state: &Path) -> Result<(), Failure> {
    let runs = directory(state, "runs")?;
    for entry in fs::read_dir(runs).map_err(|_| UNSURE)? {
        let entry = entry.map_err(|_| UNSURE)?;
        let kind = entry.file_type().map_err(|_| UNSURE)?;
        if kind.is_symlink() {
            return Err(UNSURE);
        }
        if !kind.is_dir() {
            continue;
        }
        let Some(receipt) = read_json(&entry.path(), "receipt.json").map_err(|_| UNSURE)? else {
            continue;
        };
        if receipt["voiceId"] == VOICE && receipt["status"] != "complete" {
            return Err(UNSURE);
        }
    }
    Ok(())
}

pub(super) fn activated(state: &Path) -> Result<bool, Failure> {
    let file = format!("{}.json", sha(VOICE.as_bytes()));
    Ok(read_json(state, &file)?
        .is_some_and(|record| record["activated"] == true && record["voiceId"] == VOICE))
}

pub(super) fn activate(state: &Path) -> Result<(), Failure> {
    let file = format!("{}.json", sha(VOICE.as_bytes()));
    write_json(
        state,
        &file,
        &json!({"voiceId":VOICE,"activated":true,
        "confirmedAt":crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?}),
    )
}

pub(super) fn split(narration: &str) -> Vec<String> {
    let mut clause = String::new();
    let mut phrases = Vec::new();
    let mut append = |clause: &str| {
        let mut text = clause.trim();
        while let Some((end, _)) = text.char_indices().nth(40) {
            let head = &text[..end];
            let cut = head
                .rfind(['，', '、', '：'])
                .filter(|index| head[..*index].encode_utf16().count() >= 12)
                .map_or(end, |index| index + '，'.len_utf8());
            phrases.push(text[..cut].to_owned());
            text = text[cut..].trim();
        }
        if !text.is_empty() {
            phrases.push(text.to_owned());
        }
    };
    for character in narration.chars() {
        match character {
            '\n' => {
                append(&clause);
                clause.clear();
            }
            '。' | '！' | '？' | '；' if !clause.is_empty() => {
                clause.push(character);
                append(&clause);
                clause.clear();
            }
            '。' | '！' | '？' | '；' => {}
            _ => clause.push(character),
        }
    }
    append(&clause);
    phrases
}

pub(super) struct Clip {
    pub(super) text: String,
    pub(super) key: String,
    path: PathBuf,
    pub(super) was_cached: bool,
}

impl Clip {
    pub(super) fn new(root: &Path, emotion: &str, text: String) -> Result<Self, Failure> {
        let key = sha(
            json!(["minimax-pcm32k-v1", VOICE, emotion, text, 1, 0, false])
                .to_string()
                .as_bytes(),
        );
        let path = directory(root, &format!("speech/minimax-cache/{key}"))?;
        let mut clip = Self {
            text,
            key,
            path,
            was_cached: false,
        };
        clip.was_cached = clip.read()?.is_some();
        Ok(clip)
    }

    pub(super) fn read(&self) -> Result<Option<Vec<u8>>, Failure> {
        open_directory(&self.path)?;
        let Some(receipt) = read_json(&self.path, "receipt.json")? else {
            return match open_file(&self.path, "voice.pcm") {
                Err(MISSING) => Ok(None),
                _ => Err(CACHE_INVALID),
            };
        };
        let file = open_file(&self.path, "voice.pcm").map_err(|_| CACHE_INVALID)?;
        let mut pcm = Vec::new();
        file.take(CLIP_BYTES as u64 + 1)
            .read_to_end(&mut pcm)
            .map_err(|_| CACHE_INVALID)?;
        check_clip(&pcm)?;
        if receipt["key"] != self.key
            || receipt["sha256"] != sha(&pcm)
            || receipt["samples"] != pcm.len() / 2
        {
            return Err(CACHE_INVALID);
        }
        Ok(Some(pcm))
    }

    pub(super) fn save(&self, pcm: &[u8]) -> Result<(), Failure> {
        check_clip(pcm)?;
        open_directory(&self.path)?;
        let mut staged = tempfile::NamedTempFile::new_in(&self.path).map_err(|_| WRITE_FAILED)?;
        staged
            .write_all(pcm)
            .and_then(|_| staged.as_file().sync_all())
            .map_err(|_| WRITE_FAILED)?;
        staged
            .persist_noclobber(self.path.join("voice.pcm"))
            .map_err(|_| WRITE_FAILED)?;
        write_json(
            &self.path,
            "receipt.json",
            &json!({"key":self.key,"sha256":sha(pcm),"samples":pcm.len()/2}),
        )
    }
}

fn check_clip(pcm: &[u8]) -> Result<(), Failure> {
    if pcm.is_empty() || pcm.len() % 2 != 0 || pcm.len() > CLIP_BYTES {
        return Err(CACHE_INVALID);
    }
    Ok(())
}

pub(super) struct Wave {
    path: PathBuf,
    file: File,
    bytes: usize,
}

impl Wave {
    pub(super) fn open(root: &Path) -> Result<Self, Failure> {
        open_directory(root)?;
        let path = root.join("voice.wav");
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .read(true)
            .write(true)
            .open(&path)
            .map_err(|_| WRITE_FAILED)?;
        file.write_all(&[0; 44]).map_err(|_| WRITE_FAILED)?;
        Ok(Self {
            path,
            file,
            bytes: 0,
        })
    }

    pub(super) fn duration(&self) -> f64 {
        self.bytes as f64 / (2.0 * f64::from(RATE))
    }

    pub(super) fn append(&mut self, pcm: &[u8]) -> Result<(), Failure> {
        if self.bytes + pcm.len() > FILM_BYTES {
            return Err(LIMIT);
        }
        self.file.write_all(pcm).map_err(|_| WRITE_FAILED)?;
        self.bytes += pcm.len();
        Ok(())
    }

    pub(super) fn finish(mut self) -> Result<(String, usize), Failure> {
        let samples = self.bytes as u32;
        let mut header = Vec::with_capacity(44);
        header.extend_from_slice(b"RIFF");
        header.extend_from_slice(&(samples + 36).to_le_bytes());
        header.extend_from_slice(b"WAVEfmt ");
        header.extend_from_slice(&16u32.to_le_bytes());
        header.extend_from_slice(&1u16.to_le_bytes()); // PCM
        header.extend_from_slice(&1u16.to_le_bytes()); // mono
        header.extend_from_slice(&RATE.to_le_bytes());
        header.extend_from_slice(&(RATE * 2).to_le_bytes());
        header.extend_from_slice(&2u16.to_le_bytes());
        header.extend_from_slice(&16u16.to_le_bytes());
        header.extend_from_slice(b"data");
        header.extend_from_slice(&samples.to_le_bytes());
        self.file
            .seek(SeekFrom::Start(0))
            .and_then(|_| self.file.write_all(&header))
            .and_then(|_| self.file.sync_all())
            .map_err(|_| WRITE_FAILED)?;
        sync_folder(self.path.parent().ok_or(WRITE_FAILED)?)?;
        self.file
            .seek(SeekFrom::Start(0))
            .map_err(|_| WRITE_FAILED)?;
        let mut hash = Sha256::new();
        let count = io::copy(&mut self.file, &mut hash).map_err(|_| WRITE_FAILED)?;
        if count != (44 + self.bytes) as u64 {
            return Err(WRITE_FAILED);
        }
        Ok((format!("{:x}", hash.finalize()), count as usize))
    }
}

pub(super) fn payload(clip: &Clip, emotion: &str) -> String {
    let mut voice = json!({"voice_id":VOICE,"speed":1,"vol":1,"pitch":0});
    if emotion == "calm" {
        voice["emotion"] = json!("calm");
    }
    json!({"model":MODEL,"text":clip.text,"stream":false,"voice_setting":voice,
        "audio_setting":{"sample_rate":RATE,"bitrate":128000,"format":"mp3","channel":1},
        "output_format":"hex","aigc_watermark":false})
    .to_string()
}

pub(super) struct Reply {
    pub(super) pcm: Vec<u8>,
    pub(super) trace: Option<String>,
}

pub(super) trait Transport {
    fn prepare(&mut self, stopping: &dyn Fn() -> bool) -> Result<(), Failure>;
    fn request(
        &mut self,
        payload: &str,
        run: &Path,
        stopping: &dyn Fn() -> bool,
    ) -> Result<Reply, Failure>;
}

pub(super) struct Provider<'a> {
    resources: &'a Path,
    connected: Option<(String, Tools)>,
}

impl<'a> Provider<'a> {
    pub(super) fn new(resources: &'a Path) -> Self {
        Self {
            resources,
            connected: None,
        }
    }
}

impl Transport for Provider<'_> {
    fn prepare(&mut self, stopping: &dyn Fn() -> bool) -> Result<(), Failure> {
        if self.connected.is_some() {
            return Ok(());
        }
        let tools = Tools::load(self.resources).map_err(|_| PRESET_UNAVAILABLE)?;
        let key = keychain(stopping)?;
        self.connected = Some((key, tools));
        Ok(())
    }

    fn request(
        &mut self,
        payload: &str,
        run: &Path,
        stopping: &dyn Fn() -> bool,
    ) -> Result<Reply, Failure> {
        let (key, tools) = self.connected.as_ref().ok_or(CONNECT)?;
        let mut response = tempfile::tempfile_in(run).map_err(|_| REQUEST)?;
        let out = response.try_clone().map_err(|_| REQUEST)?;
        let authorization = json!(format!("Authorization: Bearer {key}"));
        let data = json!(payload);
        let config = format!("url = \"https://api.minimax.cn/v1/t2a_v2\"\nheader = {authorization}\nheader = \"Content-Type: application/json\"\ndata-binary = {data}\n");
        let mut command =
            crate::backend::publishing::system_command("POST", "180").map_err(|_| REQUEST)?;
        let max = (RESPONSE_BYTES + 32_768).to_string();
        command.args(["--max-filesize", &max, "--write-out", "\n%{http_code}"]);
        execute(
            &mut command,
            Some(config.as_bytes()),
            out.into(),
            Duration::from_secs(185),
            stopping,
            REQUEST,
        )?;
        let mut bytes = Vec::new();
        response.seek(SeekFrom::Start(0)).map_err(|_| REQUEST)?;
        response
            .take(RESPONSE_BYTES as u64 + 32_769)
            .read_to_end(&mut bytes)
            .map_err(|_| REQUEST)?;
        let (mp3, trace) = parse_response(&bytes)?;
        let src_path = run.join("voice.mp3");
        let mut source = File::create_new(&src_path).map_err(|_| REQUEST)?;
        source
            .write_all(&mp3)
            .and_then(|_| source.sync_all())
            .map_err(|_| REQUEST)?;
        drop(source);
        let mut pcm = tempfile::tempfile_in(run).map_err(|_| REQUEST)?;
        let out = pcm.try_clone().map_err(|_| REQUEST)?;
        let mut command = Command::new(&tools.ffmpeg);
        command
            .args([
                "-v",
                "error",
                "-nostdin",
                "-xerror",
                "-protocol_whitelist",
                "file,pipe",
                "-f",
                "mp3",
                "-i",
            ])
            .arg(&src_path)
            .args([
                "-map",
                "0:a:0",
                "-ac",
                "1",
                "-ar",
                "32000",
                "-f",
                "s16le",
                "-fs",
                &(CLIP_BYTES + 65_536).to_string(),
                "pipe:1",
            ]);
        execute(
            &mut command,
            None,
            out.into(),
            Duration::from_secs(30),
            stopping,
            REQUEST,
        )?;
        pcm.seek(SeekFrom::Start(0)).map_err(|_| REQUEST)?;
        let mut decoded = Vec::new();
        pcm.take(CLIP_BYTES as u64 + 1)
            .read_to_end(&mut decoded)
            .map_err(|_| REQUEST)?;
        check_clip(&decoded)?;
        Ok(Reply {
            pcm: decoded,
            trace,
        })
    }
}

fn parse_response(bytes: &[u8]) -> Result<(Vec<u8>, Option<String>), Failure> {
    let (content, status) = bytes.split_last_chunk::<4>().ok_or(REQUEST)?;
    if status[0] != b'\n' || status[1] != b'2' || !status[2..].iter().all(u8::is_ascii_digit) {
        return Err(REQUEST);
    }
    let value: Value = serde_json::from_slice(content).map_err(|_| REQUEST)?;
    if value["base_resp"]["status_code"] != 0 || value["data"]["status"] != 2 {
        return Err(REQUEST);
    }
    let audio = value["data"]["audio"]
        .as_str()
        .filter(|audio| !audio.is_empty() && audio.len() <= RESPONSE_BYTES && audio.len() % 2 == 0)
        .ok_or(REQUEST)?;
    let trace = value["trace_id"]
        .as_str()
        .filter(|id| {
            id.len() <= 256
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        })
        .map(str::to_owned);
    Ok((decode_hex(audio)?, trace))
}

fn decode_hex(audio: &str) -> Result<Vec<u8>, Failure> {
    fn digit(b: u8) -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    }
    audio
        .as_bytes()
        .chunks_exact(2)
        .map(|b| Ok(digit(b[0]).ok_or(REQUEST)? * 16 + digit(b[1]).ok_or(REQUEST)?))
        .collect()
}

#[cfg(target_os = "macos")]
fn keychain(stopping: &dyn Fn() -> bool) -> Result<String, Failure> {
    let mut command = Command::new("/usr/bin/security");
    command.args([
        "find-generic-password",
        "-s",
        "com.xili.minimax.voice",
        "-a",
        "default",
        "-w",
    ]);
    let mut child = execute(
        &mut command,
        None,
        Stdio::piped(),
        Duration::from_secs(60),
        stopping,
        CONNECT,
    )?;
    let mut key = String::new();
    child
        .stdout
        .take()
        .ok_or(CONNECT)?
        .take(4097)
        .read_to_string(&mut key)
        .map_err(|_| CONNECT)?;
    let key = key.trim();
    if key.is_empty()
        || key.len() > 4096
        || !key.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b'+' | b'=' | b'/')
        })
    {
        return Err(CONNECT);
    }
    Ok(key.to_owned())
}

#[cfg(not(target_os = "macos"))]
fn keychain(_: &dyn Fn() -> bool) -> Result<String, Failure> {
    Err(CONNECT)
}

fn execute(
    command: &mut Command,
    input: Option<&[u8]>,
    output: Stdio,
    timeout: Duration,
    stopping: &dyn Fn() -> bool,
    failure: Failure,
) -> Result<Child, Failure> {
    if stopping() {
        return Err(CANCELLED);
    }
    let mut child = command
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(output)
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| failure)?;
    let wait = (|| {
        if let Some(input) = input {
            child
                .stdin
                .take()
                .ok_or(failure)?
                .write_all(input)
                .map_err(|_| failure)?;
        }
        let start = Instant::now();
        loop {
            if stopping() {
                return Err(CANCELLED);
            }
            if start.elapsed() >= timeout {
                return Err(failure);
            }
            if let Some(status) = child.try_wait().map_err(|_| failure)? {
                return if status.success() {
                    Ok(())
                } else {
                    Err(failure)
                };
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    })();
    if wait.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    wait.map(|_| child)
}

#[cfg(test)]
#[test]
fn provider_requires_successful_http_and_complete_audio_receipt() {
    let body = r#"{"base_resp":{"status_code":0},"data":{"status":2,"audio":"00Ff12"},"trace_id":"offline-1"}"#;
    let complete = format!("{body}\n200");
    assert_eq!(
        parse_response(complete.as_bytes()).unwrap(),
        (vec![0, 255, 18], Some("offline-1".into()))
    );
    for response in [
        format!("{body}\n307"),
        format!("{body}\n429"),
        format!("{body}\n200\n"),
        complete.replace("00Ff12", "00gg"),
        complete.replace("\"status\":2", "\"status\":1"),
        complete.replace("\"status_code\":0", "\"status_code\":17"),
    ] {
        assert_eq!(parse_response(response.as_bytes()), Err(REQUEST));
    }
}
