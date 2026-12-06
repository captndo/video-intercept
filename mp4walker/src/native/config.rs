use serde::{Deserialize, Serialize};
use serde_json::json;
use std::env;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const APP_NAME: &str = "Video Intercept";
pub const HOST_NAME: &str = "com.video_intercept.mp4walker";

#[derive(Clone, Deserialize, Serialize)]
pub struct Tools {
    pub ffmpeg: PathBuf,
    pub ffprobe: Option<PathBuf>,
}

pub fn private_dir(path: &Path) -> io::Result<()> {
    DirBuilder::new().recursive(true).mode(0o700).create(path)?;
    let info = path.symlink_metadata()?;
    if !info.is_dir() || info.permissions().mode() & 0o077 != 0 {
        return Err(io::Error::other(
            "Native application data must be a private directory (mode 0700)",
        ));
    }
    Ok(())
}

pub fn private_file(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

pub fn random_hex<const N: usize>() -> io::Result<String> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|error| io::Error::other(error.to_string()))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub fn sync_dir(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}

pub fn write_json(path: &Path, value: &impl Serialize) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("Missing parent directory"))?;
    let temp = parent.join(format!(".mp4walker-{}.tmp", random_hex::<12>()?));
    let result = (|| {
        let mut file = private_file(&temp)?;
        serde_json::to_writer(&mut file, value)?;
        file.flush()?;
        file.sync_all()?;
        fs::rename(&temp, path)?;
        sync_dir(parent)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

fn home() -> io::Result<PathBuf> {
    env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| io::Error::other("HOME is missing or is not absolute"))
}

fn xdg(key: &str, home: &Path, default: &str) -> PathBuf {
    env::var_os(key)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| home.join(default))
}

pub fn data_root() -> io::Result<PathBuf> {
    let home = home()?;
    if cfg!(target_os = "macos") {
        Ok(home.join("Library/Application Support").join(APP_NAME))
    } else {
        Ok(xdg("XDG_DATA_HOME", &home, ".local/share").join("video-intercept"))
    }
}

fn native_manifest_dirs() -> io::Result<Vec<PathBuf>> {
    let home = home()?;
    if cfg!(target_os = "macos") {
        let support = home.join("Library/Application Support");
        // Brave's macOS startup redirects native messaging lookup to Chrome's directory.
        return Ok(vec![
            support.join("Google/Chrome/NativeMessagingHosts"),
            support.join("BraveSoftware/Brave-Browser/NativeMessagingHosts"),
        ]);
    }
    Ok(vec![
        xdg("XDG_CONFIG_HOME", &home, ".config")
            .join("BraveSoftware/Brave-Browser/NativeMessagingHosts"),
    ])
}

pub fn is_extension_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|byte| (b'a'..=b'p').contains(&byte))
}

pub fn extension_origin(origin: &str) -> Option<String> {
    let origin = origin.strip_suffix('/').unwrap_or(origin);
    is_extension_id(origin.strip_prefix("chrome-extension://")?).then(|| origin.to_owned())
}

fn find_program(name: &str) -> Option<PathBuf> {
    let path = env::var_os("PATH").unwrap_or_default();
    env::split_paths(&path)
        .chain(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from))
        .filter(|directory| directory.is_absolute())
        .map(|directory| directory.join(name))
        .find(|path| {
            path.metadata()
                .is_ok_and(|info| info.is_file() && info.permissions().mode() & 0o111 != 0)
        })
}

pub fn load_tools(root: &Path) -> io::Result<Tools> {
    match fs::read(root.join("config.json")) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Tools {
            ffmpeg: find_program("ffmpeg").unwrap_or_else(|| "/usr/bin/ffmpeg".into()),
            ffprobe: find_program("ffprobe"),
        }),
        Err(error) => Err(error),
    }
}

fn works(path: &Path) -> bool {
    path.is_absolute()
        && Command::new(path)
            .arg("-version")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
}

pub fn install(args: &[String]) -> io::Result<()> {
    let [id, ffmpeg @ ..] = args else {
        return Err(io::Error::other(
            "Usage: mp4walker-native install EXTENSION_ID [/absolute/path/to/ffmpeg]",
        ));
    };
    if !is_extension_id(id) || ffmpeg.len() > 1 {
        return Err(io::Error::other(
            "Supply the 32-character ID shown in brave://extensions and optionally an absolute FFmpeg path",
        ));
    }
    let ffmpeg = ffmpeg
        .first()
        .map(PathBuf::from)
        .or_else(|| find_program("ffmpeg"))
        .filter(|path| works(path))
        .ok_or_else(|| io::Error::other("FFmpeg is missing or could not run"))?;
    let ffprobe = ffmpeg.with_file_name("ffprobe");
    let ffprobe = works(&ffprobe).then_some(ffprobe);
    let root = data_root()?;
    private_dir(&root)?;
    let executable = root.join("mp4walker-native");
    let staged = root.join(format!(".host-{}", random_hex::<12>()?));
    let result = (|| {
        let mut out = private_file(&staged)?;
        io::copy(&mut File::open(env::current_exe()?)?, &mut out)?;
        fs::set_permissions(&staged, fs::Permissions::from_mode(0o700))?;
        out.sync_all()?;
        fs::rename(&staged, &executable)?;
        sync_dir(&root)
    })();
    if result.is_err() {
        let _ = fs::remove_file(staged);
    }
    result?;
    write_json(&root.join("config.json"), &Tools { ffmpeg, ffprobe })?;
    let manifest = json!({
        "name": HOST_NAME, "description": "Video Intercept native processing host",
        "path": executable, "type": "stdio", "allowed_origins": [format!("chrome-extension://{id}/")]
    });
    for host_dir in native_manifest_dirs()? {
        fs::create_dir_all(&host_dir)?;
        write_json(&host_dir.join(format!("{HOST_NAME}.json")), &manifest)?;
        println!("Registered {HOST_NAME} in {}", host_dir.display());
    }
    Ok(())
}

pub fn uninstall() -> io::Result<()> {
    let mut removed = false;
    for host_dir in native_manifest_dirs()? {
        match fs::remove_file(host_dir.join(format!("{HOST_NAME}.json"))) {
            Ok(()) => removed = true,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    if removed {
        println!("Removed Brave registration. Native data and recordings are still on disk.");
    } else {
        println!("No Brave registration was present.");
    }
    Ok(())
}
