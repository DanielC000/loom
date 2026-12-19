use super::*;

fn pair() -> (String, String) {
    ("pred".to_owned(), "fresh".to_owned())
}

#[test]
fn a_pair_is_claimed_once_and_given_back_when_its_holder_panics() {
    let finishers = Finishers::default();
    let held = finishers.claim(&pair()).expect("the first claim holds the pair");
    assert!(finishers.claim(&pair()).is_none(), "a second finisher for the pair is refused");
    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
        let _held = held;
        panic!("the finisher panics");
    }));
    assert!(panicked.is_err());
    assert_eq!(finishers.running(), 0, "the pair is given back, so a later trigger can start a finisher");
    assert!(finishers.claim(&pair()).is_some());
}

#[test]
fn only_a_real_finish_is_logged_as_finished() {
    let lines = [Finish::Done, Finish::Settled, Finish::Obsolete, Finish::SuccessorLive, Finish::PredecessorGone].map(end_message);
    assert_eq!(lines.iter().filter(|line| line.starts_with("was finished")).count(), 1, "{lines:?}");
    assert!(
        lines[3].contains("successor is alive") && !lines[3].contains("was finished"),
        "a live successor is not a finish: {}",
        lines[3]
    );
    assert!(lines[2].contains("obsolete"), "{}", lines[2]);
}

#[test]
fn the_first_reclaim_answer_wins_and_a_settled_finish_answers_only_when_nothing_was_reclaimed() {
    let answer = |done: &[(Finish, &str)]| done.iter().fold(Owed::Nothing, |answer, (finish, fresh)| next_answer(answer, *finish, fresh));
    assert_eq!(answer(&[(Finish::Done, "f1"), (Finish::Done, "f2")]), Owed::Reclaimed("f1".to_owned()));
    assert_eq!(answer(&[(Finish::SuccessorLive, "f1"), (Finish::PredecessorGone, "f2")]), Owed::Reclaimed("f2".to_owned()));
    assert_eq!(answer(&[(Finish::Settled, "f1"), (Finish::Done, "f2")]), Owed::Reclaimed("f2".to_owned()));
    assert_eq!(answer(&[(Finish::Settled, "f1"), (Finish::Obsolete, "f2")]), Owed::Settled);
    assert_eq!(answer(&[(Finish::SuccessorLive, "f1"), (Finish::Obsolete, "f2")]), Owed::Nothing);
}
