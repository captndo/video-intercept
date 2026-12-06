use mp4walker::{converter, scanner};
use std::env;
use std::ffi::OsStr;
use std::io;
use std::path::Path;
use std::process::ExitCode;

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("mp4walker: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> io::Result<()> {
    let mut args = env::args_os().skip(1);
    let directory = args.next();
    if args.next().is_some() {
        return Err(io::Error::other("Usage: mp4walker [directory]"));
    }
    if matches!(
        directory.as_deref().and_then(OsStr::to_str),
        Some("-h" | "--help")
    ) {
        println!("Usage: mp4walker [directory]");
        println!(
            "Recursively convert recording exports in the given directory (default: current directory)."
        );
        return Ok(());
    }

    let directory = Path::new(directory.as_deref().unwrap_or_else(|| OsStr::new(".")));
    let root = directory.canonicalize().map_err(|error| {
        io::Error::other(format!("cannot open {}: {error}", directory.display()))
    })?;
    if !root.is_dir() {
        return Err(io::Error::other(format!(
            "{} is not a directory",
            root.display()
        )));
    }

    let recordings = scanner::find_recordings(&root)?;
    if recordings.is_empty() {
        println!(
            "No complete MP4 pairs or TS recordings found in {}",
            root.display()
        );
    }
    converter::convert_all(&recordings)
}
