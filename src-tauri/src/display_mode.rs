//! Picks advisory launch flags without rewriting per-game profiles or saves.
const BORDERLESS: &str = "-windowed -noborder";
const FULLSCREEN: &str = "-fullscreen";

fn user_sets_window_mode(args: &str) -> bool {
    args.split_ascii_whitespace().any(|arg| {
        let arg = arg.trim_matches('"');
        let flag = arg.split_once('=').map_or(arg, |(key, _)| key);
        let flag = flag.to_ascii_lowercase();
        matches!(flag.as_str(), "-fullscreen" | "--fullscreen" | "/fullscreen" | "-full" |
            "-windowed" | "--windowed" | "/windowed" | "-window" | "--window" | "-sw" |
            "-noborder" | "--noborder" | "-borderless" | "--borderless" | "-popupwindow" |
            "-screen-fullscreen" | "-window-mode" | "--window-mode")
    })
}

pub fn with_display_mode(args: &str, choice: Option<&str>) -> String {
    let flags = match choice {
        Some("default") => "",
        Some("borderless") => BORDERLESS,
        Some("fullscreen") => FULLSCREEN,
        _ if user_sets_window_mode(args) => "",
        _ => BORDERLESS,
    };
    let args = args.trim();
    match (args.is_empty(), flags.is_empty()) {
        (_, true) => args.to_owned(),
        (true, false) => flags.to_owned(),
        (false, false) => format!("{args} {flags}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_applies_to_existing_and_new_games_without_override() {
        assert_eq!(with_display_mode("", None), "-windowed -noborder");
        assert_eq!(with_display_mode("--skip-intro", None), "--skip-intro -windowed -noborder");
        assert_eq!(with_display_mode("", Some("legacy-unknown")), "-windowed -noborder");
    }

    #[test]
    fn preserves_saved_mode_and_manual_arguments() {
        assert_eq!(with_display_mode("--skip-intro", Some("default")), "--skip-intro");
        assert_eq!(with_display_mode("", Some("fullscreen")), "-fullscreen");
        assert_eq!(with_display_mode("-dx12", Some("borderless")), "-dx12 -windowed -noborder");
        for args in ["-FULLSCREEN -dx12", "--window-mode=exclusive", "-screen-fullscreen 1", "-windowed -noborder"] {
            assert_eq!(with_display_mode(args, None), args);
        }
        assert_eq!(with_display_mode(r#"-config "C:\Games\A Game.cfg""#, None),
            r#"-config "C:\Games\A Game.cfg" -windowed -noborder"#);
    }
}
