#[cfg(unix)]
fn main() -> std::process::ExitCode {
    if let Err(error) = mp4walker::native::run() {
        eprintln!("mp4walker-native: {error}");
        return std::process::ExitCode::FAILURE;
    }
    std::process::ExitCode::SUCCESS
}

#[cfg(not(unix))]
fn main() -> std::process::ExitCode {
    eprintln!("mp4walker-native supports macOS and Linux");
    std::process::ExitCode::FAILURE
}
