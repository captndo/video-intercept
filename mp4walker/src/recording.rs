use std::path::{Path, PathBuf};

pub enum Recording {
    SplitMp4 {
        video: PathBuf,
        audio: PathBuf,
        output: PathBuf,
    },
    TransportStream {
        input: PathBuf,
        output: PathBuf,
    },
}

impl Recording {
    pub fn output(&self) -> &Path {
        match self {
            Self::SplitMp4 { output, .. } | Self::TransportStream { output, .. } => output,
        }
    }
}
