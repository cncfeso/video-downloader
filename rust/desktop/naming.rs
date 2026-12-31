//! Filename templates shared by new downloads and resumed desktop jobs.
//! Dates are formatted by the host in the user's local time zone.
use super::http::field;
use crate::links;
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

fn segment(input: &str, n: usize) -> String {
    let replaced = input.replace(
        |c: char| {
            c.is_ascii_control()
                || matches!(
                    c,
                    '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | '%'
                )
        },
        "_",
    );
    let text = replaced.trim();
    let safe = text[..text.floor_char_boundary(n)].trim_end_matches([' ', '.']);
    if safe.is_empty() {
        return "media".into();
    }
    links::filename(safe, n)
}

fn join(parts: &[&str]) -> String {
    parts
        .iter()
        .copied()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("_")
}

pub(super) fn basename(job: &Value, local_date: &str) -> String {
    let first = |keys: &[&str]| {
        keys.iter()
            .map(|k| field(job, k))
            .find(|v| !v.is_empty())
            .unwrap_or_default()
    };
    let title = field(job, "title");
    let author = first(&["author", "channel"]);
    let account = first(&["authorId", "author", "channel"]);
    let template = field(job, "filenameTemplate");
    let date =
        if local_date.len() == 10 && local_date.bytes().all(|c| c.is_ascii_digit() || c == b'-') {
            local_date
        } else {
            ""
        };
    let name = match template {
        "custom" => {
            static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
                Regex::new(r"\{(title|id|authorId|author|channel|artist|date)\}").unwrap()
            });
            TOKEN
                .replace_all(
                    field(job, "customFilenameTemplate"),
                    |capture: &regex::Captures<'_>| {
                        match &capture[1] {
                            "title" => title,
                            "id" => first(&["mediaId", "itemId"]),
                            "authorId" => account,
                            "author" => field(job, "author"),
                            "channel" => first(&["channel", "author"]),
                            "artist" => first(&["artist", "author"]),
                            _ => date,
                        }
                        .to_owned()
                    },
                )
                .into_owned()
        }
        "" | "title" => title.to_owned(),
        "title-author" | "title-author-date" => {
            let name = if author.trim().is_empty() {
                String::new()
            } else {
                segment(author, 60)
            };
            let suffix = join(&[
                &name,
                if template == "title-author-date" {
                    date
                } else {
                    ""
                },
            ]);
            // Keep long titles from crowding out the author and date.
            let reserve = suffix.len() + usize::from(!suffix.is_empty());
            join(&[&segment(title, 150 - reserve), &suffix])
        }
        "author-date-title" => join(&[account, date, title]),
        _ => join(&[account, title]),
    };
    segment(&name, 150)
}
