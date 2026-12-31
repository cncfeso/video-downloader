#[cfg(not(target_os = "android"))]
fn main() {
    use serde_json::{Value, json};
    use std::io::{self, BufRead, Read};
    use videocore::{Problem, desktop};
    // Never print input, process arguments or network errors to logs.
    std::panic::set_hook(Box::new(|_| {}));
    let stdin = io::stdin();
    let mut input = stdin.lock();
    let session = std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--session"));
    let mut app = desktop::App::default();
    loop {
        let mut line = Vec::new();
        match input
            .by_ref()
            .take(32 * 1024 * 1024 + 1)
            .read_until(b'\n', &mut line)
        {
            Ok(0) | Err(_) => break,
            Ok(n) if n > 32 * 1024 * 1024 => break,
            _ => {}
        }
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let q: Value = serde_json::from_slice(&line)
                .map_err(|_| Problem::new("本地请求格式有误。").code("protocol"))?;
            if session {
                app.apply(q)
            } else {
                desktop::execute(q)
            }
        }))
        .unwrap_or_else(|_| Err(Problem::malformed()));
        match result {
            Ok(data) => {
                if desktop::emit(json!({"kind":"result","result":data})).is_err() {
                    break;
                }
            }
            Err(e) => {
                let _ = desktop::emit(
                    json!({"kind":"error","message":e.message,"code":e.code,"retry":e.retry}),
                );
                if !session {
                    std::process::exit(1);
                }
            }
        }
        if !session {
            break;
        }
    }
}
#[cfg(target_os = "android")]
fn main() {}
