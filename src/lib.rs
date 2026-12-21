pub mod asr;

pub fn single_line(raw: &str) -> String {
    raw.split(|c: char| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Result of comparing the foreground window, focused control, and caret with
/// the snapshot taken at key-down. Unavailable or stale evidence is Unknown.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetMatch {
    Same,
    Changed,
    Unknown,
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Delivery {
    Skip,
    Type(String),
    Clipboard(String),
}

/// Decide after inference, using independent comparisons at key-up and delivery.
/// A missing key-down snapshot must yield Unknown for both comparisons.
pub fn prepare_delivery(raw: &str, at_release: TargetMatch, before_input: TargetMatch) -> Delivery {
    let line = single_line(raw);

    if line.is_empty() {
        Delivery::Skip
    } else if at_release == TargetMatch::Same && before_input == TargetMatch::Same {
        Delivery::Type(line)
    } else {
        Delivery::Clipboard(line)
    }
}

#[cfg(test)]
mod tests {
    use super::{prepare_delivery, Delivery, TargetMatch::*};

    #[test]
    fn types_only_when_both_comparisons_match() {
        for release in [Same, Changed, Unknown] {
            for delivery in [Same, Changed, Unknown] {
                let expected = if matches!((release, delivery), (Same, Same)) {
                    Delivery::Type("hello".into())
                } else {
                    Delivery::Clipboard("hello".into())
                };
                assert_eq!(prepare_delivery("hello", release, delivery), expected);
            }
        }
    }

    #[test]
    fn both_destinations_receive_one_line_without_enter_or_tab() {
        let input = "\r\n查看  src/main.rs\r\n运行\tcargo test\u{2028}再看\u{2029}README\n";
        let line = "查看  src/main.rs 运行 cargo test 再看 README";
        assert_eq!(
            prepare_delivery(input, Same, Same),
            Delivery::Type(line.into())
        );
        assert_eq!(
            prepare_delivery(input, Same, Unknown),
            Delivery::Clipboard(line.into())
        );
    }

    #[test]
    fn preserves_paths_and_identifiers() {
        let input = r"请检查 C:\My Project\src\foo_bar.rs 和 FooBar::new()";
        assert_eq!(
            prepare_delivery(input, Same, Same),
            Delivery::Type(input.into())
        );
    }

    #[test]
    fn empty_result_leaves_both_destinations_alone() {
        for state in [Same, Changed, Unknown] {
            assert_eq!(prepare_delivery(" \r\n\t ", Same, state), Delivery::Skip);
        }
    }
}
