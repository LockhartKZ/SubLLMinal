use chardetng::{EncodingDetector, Iso2022JpDetection, Utf8Detection};
use encoding_rs::{Encoding, UTF_16BE, UTF_16LE};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

/// UTF-16 without a byte-order mark: digits, times and line ends have a zero in
/// every other byte.
fn guess_utf16(bytes: &[u8]) -> Option<&'static Encoding> {
    let head = &bytes[..bytes.len().min(1024)];
    let zeros = |offset: usize| {
        head.iter()
            .skip(offset)
            .step_by(2)
            .filter(|b| **b == 0)
            .count()
    };
    let (even, odd) = (zeros(0), zeros(1));
    let enough = head.len() / 8; // a quarter of the characters
    if odd > enough && odd > 4 * even {
        Some(UTF_16LE)
    } else if even > enough && even > 4 * odd {
        Some(UTF_16BE)
    } else {
        None
    }
}

/// UTF-8 text, also with a few damaged bytes (these become U+FFFD). `None` when
/// the file looks like another encoding.
fn decode_utf8(bytes: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(bytes);
    let damaged = text.matches('\u{FFFD}').count();
    let good = text.chars().filter(|c| !c.is_ascii()).count() - damaged;
    // An escape byte means ISO-2022-JP, which is plain ASCII to a UTF-8 decoder.
    (good >= 3 * damaged && !bytes.contains(&0x1B)).then(|| text.into_owned())
}

/// Decode a subtitle to UTF-8. They arrive in many encodings (UTF-8, UTF-16,
/// Windows-1256 for Arabic, Windows-1251 for Cyrillic, etc.): honour a
/// byte-order mark, then try UTF-16 and UTF-8, then let `chardetng` guess.
fn decode_to_utf8(bytes: &[u8]) -> String {
    let encoding = match Encoding::for_bom(bytes) {
        Some((encoding, _)) => encoding,
        None => match guess_utf16(bytes) {
            Some(encoding) => encoding,
            None => {
                if let Some(text) = decode_utf8(bytes) {
                    return text;
                }
                let mut detector = EncodingDetector::new(Iso2022JpDetection::Allow);
                detector.feed(bytes, true);
                detector.guess(None, Utf8Detection::Allow)
            }
        },
    };
    encoding.decode(bytes).0.into_owned() // also removes the byte-order mark
}

/// More than any real subtitle, also with embedded fonts.
const MAX_BYTES: u64 = 64 * 1024 * 1024;

/// The commands below take any path the user picks (so the fs plugin's scopes
/// do not fit), but only for subtitle files.
fn check_extension(path: &str) -> Result<(), String> {
    let extension = Path::new(path).extension().and_then(|e| e.to_str());
    match extension.map(str::to_lowercase).as_deref() {
        Some("srt" | "ass" | "ssa") => Ok(()),
        _ => Err("The file name must end in .srt, .ass or .ssa.".into()),
    }
}

/// Read a subtitle the user picked, as UTF-8.
#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    check_extension(&path)?;
    let fail = |e: std::io::Error| format!("Could not read {path}: {e}");
    let info = fs::metadata(&path).map_err(fail)?;
    if !info.is_file() || info.len() > MAX_BYTES {
        return Err(format!("{path} is too large to be a subtitle file."));
    }
    Ok(decode_to_utf8(&fs::read(&path).map_err(fail)?))
}

/// Write to a new file beside the target and move it into place, so a full disk
/// or a crash cannot damage the file that was there.
fn replace_file(target: &Path, contents: &[u8]) -> std::io::Result<()> {
    // Write through a link to the file it points at, not over the link.
    let target = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    let mut name = target.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{}.tmp", std::process::id()));
    let temporary = target.with_file_name(name);
    let written = (|| {
        let mut file = fs::File::create(&temporary)?;
        file.write_all(contents)?;
        if let Ok(old) = fs::metadata(&target) {
            file.set_permissions(old.permissions())?;
        }
        file.sync_all()?;
        fs::rename(&temporary, &target)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    written
}

/// Write UTF-8 text to the path the user picked via the save dialog.
#[tauri::command]
fn write_text_file(path: String, contents: String) -> Result<(), String> {
    check_extension(&path)?;
    replace_file(Path::new(&path), contents.as_bytes())
        .map_err(|e| format!("Could not write {path}: {e}"))
}

/// The store plugin starts empty when it cannot read its file, and then writes
/// over it. Keep a copy of a damaged file; returns where.
fn rescue(settings: &Path) -> Option<PathBuf> {
    let bytes = fs::read(settings).ok()?;
    if serde_json::from_slice::<serde_json::Map<_, _>>(&bytes).is_ok() {
        return None;
    }
    let copy = settings.with_extension("bak.json");
    fs::write(&copy, bytes).ok()?;
    Some(copy)
}

/// Call before the store is loaded. `name` is the store's file name.
#[tauri::command]
fn rescue_settings(app: tauri::AppHandle, name: &str) -> Option<PathBuf> {
    rescue(&tauri_plugin_store::resolve_store_path(&app, name).ok()?)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        // "Open folder" reveals the saved file in the OS file manager
        // (Explorer/Finder/…) — cross-platform, replaces a Windows-only command.
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            read_text_file,
            write_text_file,
            rescue_settings
        ])
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::{decode_to_utf8, read_text_file, rescue, write_text_file};
    use encoding_rs::{
        Encoding, GBK, ISO_2022_JP, SHIFT_JIS, WINDOWS_1251, WINDOWS_1252, WINDOWS_1256,
    };
    use std::{fs, path::PathBuf};

    const SRT: &str = "1\r\n00:00:01,000 --> 00:00:02,000\r\n";

    /// An empty folder for one test.
    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("subllminal-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_damaged_byte_does_not_change_the_encoding() {
        for text in [
            "مرحبا بالعالم",
            "Où est-ce qu'on va ? À l'école, déjà !",
            "你好，世界",
            "Привет, мир",
        ] {
            let file = format!("{SRT}{text}\r\n");
            // A stray byte at the end, and a file cut off inside a character.
            let stray = [file.as_bytes(), &[0xE9]].concat();
            assert_eq!(decode_to_utf8(&stray), format!("{file}\u{FFFD}"));
            let cut = [file.as_bytes(), &"م".as_bytes()[..1]].concat();
            assert_eq!(decode_to_utf8(&cut), format!("{file}\u{FFFD}"));
        }
    }

    #[test]
    fn older_encodings_are_still_recognised() {
        let cases: [(&'static Encoding, &str); 6] = [
            (WINDOWS_1252, "Où est-ce qu'on va ? À l'école, déjà !"),
            (WINDOWS_1256, "السلام عليكم، كيف حالك؟ نعم، شكرا"),
            (WINDOWS_1251, "Привет, как дела? Всё хорошо, спасибо"),
            (GBK, "你好，世界。我们明天在学校见面，好吗？"),
            (SHIFT_JIS, "こんにちは、世界。明日学校で会いましょう"),
            (ISO_2022_JP, "こんにちは、世界。明日学校で会いましょう"),
        ];
        for (encoding, text) in cases {
            let (bytes, _, unmappable) = encoding.encode(text);
            assert!(!unmappable);
            assert_eq!(decode_to_utf8(&bytes), text, "{}", encoding.name());
        }
    }

    #[test]
    fn utf16_without_a_mark_is_decoded() {
        for text in ["Hello", "مرحبا بالعالم", "你好，世界。我们明天在学校见面"]
        {
            let file = format!("{SRT}{text}\r\n");
            let le: Vec<u8> = file.encode_utf16().flat_map(u16::to_le_bytes).collect();
            let be: Vec<u8> = file.encode_utf16().flat_map(u16::to_be_bytes).collect();
            assert_eq!(decode_to_utf8(&le), file);
            assert_eq!(decode_to_utf8(&be), file);
        }
    }

    #[test]
    fn a_failed_save_keeps_the_old_file() {
        let dir = folder("save");
        let path = dir.join("a.srt").to_str().unwrap().to_string();
        write_text_file(path.clone(), "old".into()).unwrap();
        write_text_file(path.clone(), "new".into()).unwrap();
        assert_eq!(read_text_file(path.clone()).unwrap(), "new");

        // A folder in the way of the temporary file makes the write fail.
        let blocker = dir.join(format!("a.srt.{}.tmp", std::process::id()));
        fs::create_dir(&blocker).unwrap();
        assert!(write_text_file(path.clone(), "newer".into()).is_err());
        assert_eq!(read_text_file(path).unwrap(), "new");
        fs::remove_dir(&blocker).unwrap();
        assert_eq!(
            fs::read_dir(&dir).unwrap().count(),
            1,
            "nothing left behind"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_damaged_settings_file_is_kept() {
        let dir = folder("settings");
        let settings = dir.join("settings.json");
        assert_eq!(rescue(&settings), None, "no file yet");
        fs::write(&settings, r#"{"app":{"glossary":"a = b"}}"#).unwrap();
        assert_eq!(rescue(&settings), None, "nothing wrong");
        fs::write(&settings, r#"{"app":{"glossary":"a = "#).unwrap();
        let copy = rescue(&settings).unwrap();
        assert_eq!(copy, dir.join("settings.bak.json"));
        assert_eq!(fs::read(copy).unwrap(), fs::read(&settings).unwrap());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_subtitle_files_are_read_or_written() {
        let dir = folder("extension");
        for name in ["a.txt", "a", "a.srt.exe", ".srt"] {
            let path = dir.join(name).to_str().unwrap().to_string();
            fs::write(&path, "secret").unwrap();
            assert!(read_text_file(path.clone()).is_err(), "{name}");
            assert!(write_text_file(path.clone(), "x".into()).is_err(), "{name}");
            assert_eq!(fs::read(&path).unwrap(), b"secret");
        }
        let upper = dir.join("A.SRT").to_str().unwrap().to_string();
        write_text_file(upper.clone(), "x".into()).unwrap();
        fs::File::options()
            .write(true)
            .open(&upper)
            .unwrap()
            .set_len(super::MAX_BYTES + 1)
            .unwrap();
        assert!(read_text_file(upper).unwrap_err().contains("too large"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn plain_utf8_is_unchanged() {
        assert_eq!(decode_to_utf8("Hello مرحبا".as_bytes()), "Hello مرحبا");
    }

    #[test]
    fn utf8_bom_is_stripped() {
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice("Hi".as_bytes());
        assert_eq!(decode_to_utf8(&bytes), "Hi");
    }

    #[test]
    fn utf16le_bom_is_decoded() {
        // "Hi" encoded UTF-16LE with a byte-order mark.
        let bytes = [0xFF, 0xFE, b'H', 0x00, b'i', 0x00];
        assert_eq!(decode_to_utf8(&bytes), "Hi");
    }

    #[test]
    fn windows_1256_arabic_is_decoded() {
        // A full Windows-1256 line gives the detector enough to guess correctly.
        // Bytes below are "السلام عليكم" in Windows-1256.
        let bytes = [
            0xC7, 0xE1, 0xD3, 0xE1, 0xC7, 0xE3, 0x20, 0xDA, 0xE1, 0xED, 0xE3,
        ];
        let decoded = decode_to_utf8(&bytes);
        assert!(
            decoded.contains('ا') && decoded.contains('م'),
            "got {decoded:?}"
        );
    }
}
