//! The pure pieces of a cap: the one-retry rule and the shape of the `usage_latch_armed` detail.

use std::cell::Cell;

use serde_json::json;

use super::*;

fn write_error() -> RecordError {
    RecordError::Write(io::Error::other("write failed"))
}

fn refused() -> RecordError {
    RecordError::Refused(io::Error::from(io::ErrorKind::PermissionDenied))
}

#[test]
fn a_failed_write_is_tried_once_more_and_the_second_answer_stands() {
    let calls = Cell::new(0);
    let result = record_with_one_retry(|| {
        calls.set(calls.get() + 1);
        if calls.get() == 1 {
            Err(write_error())
        } else {
            Ok(Some(7))
        }
    });
    assert_eq!((calls.get(), result.unwrap()), (2, Some(7)));
}

#[test]
fn a_write_that_fails_twice_is_tried_no_third_time() {
    let calls = Cell::new(0);
    let result = record_with_one_retry(|| {
        calls.set(calls.get() + 1);
        Err(write_error())
    });
    assert_eq!(calls.get(), 2);
    assert_eq!(result.unwrap_err().label(), "write");
}

fn unreadable() -> RecordError {
    RecordError::Unreadable(io::Error::from(io::ErrorKind::PermissionDenied))
}

#[test]
fn a_record_that_could_not_be_read_is_tried_once_more_so_a_passing_sharing_violation_loses_no_hit() {
    let calls = Cell::new(0);
    let result = record_with_one_retry(|| {
        calls.set(calls.get() + 1);
        if calls.get() == 1 {
            Err(unreadable())
        } else {
            Ok(Some(9))
        }
    });
    assert_eq!((calls.get(), result.unwrap()), (2, Some(9)));
}

#[test]
fn a_record_that_cannot_be_read_twice_is_held_and_tried_no_third_time() {
    let calls = Cell::new(0);
    let result = record_with_one_retry(|| {
        calls.set(calls.get() + 1);
        Err(unreadable())
    });
    assert_eq!(calls.get(), 2);
    assert_eq!(result.unwrap_err().label(), "held");
}

#[test]
fn a_link_is_never_retried_because_a_link_stays_a_link() {
    let calls = Cell::new(0);
    let result = record_with_one_retry(|| {
        calls.set(calls.get() + 1);
        Err(refused())
    });
    assert_eq!(calls.get(), 1);
    assert_eq!(result.unwrap_err().label(), "held");
}

fn home_refused() -> RecordError {
    RecordError::HomeRefused(loom_engine::HomeRefusal("the home moved".into()))
}

/// A swapped home stays swapped: a second attempt only asks the same question (mutant m8625).
#[test]
fn a_refused_home_is_never_retried() {
    let calls = Cell::new(0);
    let result = record_with_one_retry(|| {
        calls.set(calls.get() + 1);
        Err(home_refused())
    });
    assert_eq!(calls.get(), 1);
    assert_eq!(result.unwrap_err().label(), "home");
}

#[test]
fn a_record_that_lands_is_not_tried_again() {
    let calls = Cell::new(0);
    let result = record_with_one_retry(|| {
        calls.set(calls.get() + 1);
        Ok(None)
    });
    assert_eq!((calls.get(), result.unwrap()), (1, None));
}

#[test]
fn the_armed_detail_serialises_a_whole_reset_as_an_integer_and_the_merged_reset_with_it() {
    let detail = armed_detail(Some(1_797_336_000.0), &Ok(Some(1_797_336_000)));
    assert!(detail["resetsAtSeconds"].is_i64(), "{detail}");
    assert!(detail["mergedResetsAtSeconds"].is_i64(), "{detail}");
    let text = serde_json::to_string(&detail).unwrap();
    assert!(text.contains(r#""resetsAtSeconds":1797336000"#) && text.contains(r#""mergedResetsAtSeconds":1797336000"#), "{text}");
    assert!(!text.contains(".0"), "{text}");
}

#[test]
fn a_fractional_reset_stays_fractional() {
    let detail = armed_detail(Some(1_797_336_000.5), &Ok(None));
    assert_eq!(detail["resetsAtSeconds"], json!(1_797_336_000.5));
}

#[test]
fn an_absent_member_omits_its_key_and_is_never_null() {
    assert_eq!(armed_detail(None, &Ok(None)), json!({}));
    assert_eq!(armed_detail(None, &Ok(Some(5))), json!({ "mergedResetsAtSeconds": 5 }));
    assert_eq!(armed_detail(Some(5.0), &Ok(None)), json!({ "resetsAtSeconds": 5 }));
}

#[test]
fn a_failed_record_names_its_class_and_carries_no_merged_reset() {
    assert_eq!(armed_detail(Some(5.0), &Err(refused())), json!({ "resetsAtSeconds": 5, "recordFailed": "held" }));
    assert_eq!(armed_detail(None, &Err(write_error())), json!({ "recordFailed": "write" }));
    assert_eq!(armed_detail(Some(5.0), &Err(home_refused())), json!({ "resetsAtSeconds": 5, "recordFailed": "home" }));
}
