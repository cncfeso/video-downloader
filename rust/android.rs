//! JNI runs entirely on the calling thread. No global JNI references, JVM callbacks on native
//! threads or retained credentials. One reusable array carries each response body.
use crate::{Host, Media, Problem, Result, links, resolve, transfer};
use jni::{
    JNIEnv,
    objects::{JByteArray, JObject, JString, JValue},
    sys::jstring,
};
use serde_json::{Value, json};
use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    path::Path,
};

impl From<jni::errors::Error> for Problem {
    fn from(_: jni::errors::Error) -> Self {
        Problem::new("无法调用系统服务，请重新打开应用。")
    }
}
struct Bridge<'frame, 'local> {
    env: &'frame mut JNIEnv<'local>,
    object: JObject<'local>,
    buffer: JByteArray<'local>,
}
impl Host for Bridge<'_, '_> {
    fn call(&mut self, request: Value) -> Result<Value> {
        self.env.with_local_frame(12, |env| -> Result<_> {
            let msg = env.new_string(request.to_string())?;
            let reply = env
                .call_method(
                    &self.object,
                    "exchange",
                    "(Ljava/lang/String;)Ljava/lang/String;",
                    &[JValue::Object(&msg)],
                )?
                .l()?;
            let reply = JString::from(reply);
            let text: String = env.get_string(&reply)?.into();
            let parsed: Value = serde_json::from_str(&text)?;
            if let Some(error) = parsed.get("failure") {
                return Err(serde_json::from_value(error.clone())?);
            }
            Ok(parsed)
        })
    }
    fn checkpoint(&mut self) -> Result<()> {
        if self
            .env
            .call_method(&self.object, "active", "()Z", &[])?
            .z()?
        {
            Ok(())
        } else {
            Err(Problem::new("已取消").code("cancelled"))
        }
    }
    fn read(&mut self, buf: &mut [u8]) -> Result<usize> {
        let max = buf.len().min(128 * 1024) as i32;
        let n = self
            .env
            .call_method(
                &self.object,
                "read",
                "([BI)I",
                &[JValue::Object(&self.buffer), JValue::Int(max)],
            )?
            .i()?;
        match n {
            -1 => Ok(0),
            -2 => Err(Problem::new("已暂停").code("interrupted")),
            -3 => Err(Problem::new("已取消").code("cancelled")),
            _ if n <= 0 || n > max => Err(Problem::network("网络中断，请检查网络后重试。")),
            _ => {
                // SAFETY: Java byte and Rust u8 are one byte with alignment 1. Every bit pattern
                // is valid, n is bounded by buf.len(), and the JNI copy finishes before returning.
                let bytes = unsafe {
                    std::slice::from_raw_parts_mut(buf.as_mut_ptr().cast::<i8>(), n as usize)
                };
                self.env.get_byte_array_region(&self.buffer, 0, bytes)?;
                Ok(n as usize)
            }
        }
    }
}
fn dispatch(host: &mut Bridge<'_, '_>, q: Value) -> Result<Value> {
    let s = |k: &str| q[k].as_str().unwrap_or_default();
    match s("op") {
        "link" => Ok(json!({"value":links::normalize(s("text"),true)?})),
        "site" => Ok(json!({"value":links::site(&links::checked(s("url"),true)?)})),
        "share" => Ok(json!({"value":links::share(&links::checked(s("url"),true)?)?})),
        "filename" => Ok(json!({"value":links::filename(s("text"),54)})),
        "resolve" => Ok(serde_json::to_value(resolve::resolve(
            host,
            s("url"),
            q["tencent"] == true,
        )?)?),
        "transfer" => {
            let m: Media = serde_json::from_value(q["media"].clone())?;
            let v = m
                .formats
                .iter()
                .find(|v| v.id == s("id"))
                .ok_or_else(Problem::malformed)?;
            let dir = Path::new(s("dir"));
            if !dir.is_absolute() {
                return Err(Problem::malformed());
            }
            let file = transfer::download(host, &m, v, dir)?;
            Ok(json!({"file":file}))
        }
        _ => Err(Problem::malformed()),
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_cncfeso_videodownloader_Core_invoke<'local>(
    mut env: JNIEnv<'local>,
    object: JObject<'local>,
    input: JString<'local>,
) -> jstring {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<Value> {
        let text: String = env.get_string(&input)?.into();
        let query: Value = serde_json::from_str(&text)?;
        let size = if matches!(query["op"].as_str(), Some("resolve" | "transfer")) {
            128 * 1024
        } else {
            0
        };
        let buffer = env.new_byte_array(size)?;
        let mut host = Bridge {
            env: &mut env,
            object,
            buffer,
        };
        let result = dispatch(&mut host, query);
        if size > 0 {
            host.close();
        }
        result
    }))
    .unwrap_or_else(|_| Err(Problem::malformed()));
    if env.exception_check().unwrap_or(true) {
        return std::ptr::null_mut();
    }
    let reply = match result {
        Ok(data) => json!({"result":data}),
        Err(e) => json!({"error":e.message}),
    };
    env.new_string(reply.to_string())
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}
