use serde_json::Value;
use std::io::{self, Read, Write};

const MAX_FRAME: usize = 64 * 1024;

pub fn read_frame(reader: &mut impl Read) -> io::Result<Option<Value>> {
    let mut length = [0; 4];
    if reader.read(&mut length[..1])? == 0 {
        return Ok(None);
    }
    reader.read_exact(&mut length[1..])?;
    let length = u32::from_ne_bytes(length) as usize;
    if length == 0 || length > MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid native message length",
        ));
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body)?;
    Ok(Some(serde_json::from_slice(&body)?))
}

pub fn write_frame(writer: &mut impl Write, value: &Value) -> io::Result<()> {
    let body = serde_json::to_vec(value)?;
    if body.len() > MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Native response exceeds frame limit",
        ));
    }
    writer.write_all(&(body.len() as u32).to_ne_bytes())?;
    writer.write_all(&body)?;
    writer.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn distinguishes_eof_from_truncation_and_invalid_input() {
        assert!(read_frame(&mut &[][..]).unwrap().is_none());
        assert_eq!(
            read_frame(&mut &[1, 0][..]).unwrap_err().kind(),
            io::ErrorKind::UnexpectedEof
        );
        assert!(read_frame(&mut &((MAX_FRAME + 1) as u32).to_ne_bytes()[..]).is_err());
        let mut malformed = 1u32.to_ne_bytes().to_vec();
        malformed.push(b'x');
        assert!(read_frame(&mut malformed.as_slice()).is_err());
    }

    #[test]
    fn frames_consecutive_messages() {
        let mut buffer = vec![];
        write_frame(&mut buffer, &json!({"v": 1})).unwrap();
        write_frame(&mut buffer, &json!({"type": "ping"})).unwrap();
        let mut input = buffer.as_slice();
        assert_eq!(read_frame(&mut input).unwrap().unwrap()["v"], 1);
        assert_eq!(read_frame(&mut input).unwrap().unwrap()["type"], "ping");
        assert!(read_frame(&mut input).unwrap().is_none());
    }
}
