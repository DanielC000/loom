use super::*;

#[test]
fn a_store_fault_answers_the_crates_text_and_never_the_cause() {
    let refusal = RecycleError::Store(StoreError::Invariant("the cause that must stay in the log")).into_refusal();
    assert_eq!(refusal.message, "the store could not complete this call (see the daemon log)");
    assert!(!refusal.barred);
}

#[test]
fn every_other_refusal_keeps_its_own_text_and_the_barred_flag() {
    let barred = RecycleError::Barred.into_refusal();
    assert!(barred.barred);
    assert_eq!(barred.message, RecycleError::Barred.to_string());
    let plain = RecycleError::Refused("cannot recycle: whole text".to_owned()).into_refusal();
    assert_eq!((plain.message.as_str(), plain.barred), ("cannot recycle: whole text", false));
}
