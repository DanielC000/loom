//! Runs the effects of one session's hooks in the order the hooks arrived. A turn is taken on the hook queue's drain task, where arrival order is
//! known, and begun on the task that applies the effects, which waits for the turn before it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use tokio::sync::oneshot;

struct Tail {
    generation: u64,
    done: oneshot::Receiver<()>,
}

#[derive(Default)]
struct Book {
    next: u64,
    tails: HashMap<String, Tail>,
}

#[derive(Default)]
pub struct Lanes {
    book: Mutex<Book>,
}

impl Lanes {
    fn book(&self) -> std::sync::MutexGuard<'_, Book> {
        self.book.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Whether every turn taken has ended: a test's sync point for "all the effects of the hooks handed in so far are done".
    #[cfg(test)]
    pub fn is_idle(&self) -> bool {
        self.book().tails.is_empty()
    }

    /// The next turn of `session_id`: it begins when the turn taken before it has ended, however that one ended.
    pub fn enter(self: &Arc<Self>, session_id: &str) -> Turn {
        let (end, done) = oneshot::channel();
        let mut book = self.book();
        book.next += 1;
        let generation = book.next;
        let prior = book.tails.insert(session_id.to_owned(), Tail { generation, done }).map(|tail| tail.done);
        Turn { lanes: Arc::clone(self), session_id: session_id.to_owned(), generation, prior, _end: end }
    }
}

/// One session's turn. Dropping it, finished or not, lets the next turn begin and forgets the session once no later turn was taken.
pub struct Turn {
    lanes: Arc<Lanes>,
    session_id: String,
    generation: u64,
    prior: Option<oneshot::Receiver<()>>,
    _end: oneshot::Sender<()>,
}

impl Turn {
    pub async fn begin(&mut self) {
        if let Some(prior) = self.prior.take() {
            let _ = prior.await;
        }
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        let mut book = self.lanes.book();
        if book.tails.get(&self.session_id).is_some_and(|tail| tail.generation == self.generation) {
            book.tails.remove(&self.session_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    /// The later turn's task is spawned (and so polled) first: without the lane it would begin first.
    #[tokio::test]
    async fn turns_of_one_session_begin_in_the_order_they_were_taken_whatever_order_they_are_polled_in() {
        let lanes = Arc::new(Lanes::default());
        let (first, second, third) = (lanes.enter("s"), lanes.enter("s"), lanes.enter("s"));
        let order = Arc::new(Mutex::new(Vec::new()));
        let run = |mut turn: Turn, name: &'static str| {
            let order = Arc::clone(&order);
            tokio::spawn(async move {
                turn.begin().await;
                order.lock().unwrap().push(name);
            })
        };
        let (third_task, second_task) = (run(third, "third"), run(second, "second"));
        let mut first = first;
        first.begin().await;
        drop(first);
        second_task.await.unwrap();
        third_task.await.unwrap();
        assert_eq!(*order.lock().unwrap(), ["second", "third"]);
    }

    #[tokio::test]
    async fn a_turn_dropped_without_beginning_still_lets_the_next_begin_and_the_last_forgets_the_session() {
        let lanes = Arc::new(Lanes::default());
        let (first, mut second) = (lanes.enter("s"), lanes.enter("s"));
        drop(first);
        second.begin().await;
        assert!(lanes.book().tails.contains_key("s"));
        drop(second);
        assert!(lanes.book().tails.is_empty());
    }

    #[tokio::test]
    async fn sessions_do_not_wait_for_each_other() {
        let lanes = Arc::new(Lanes::default());
        let (_held, mut other) = (lanes.enter("a"), lanes.enter("b"));
        tokio::time::timeout(Duration::from_secs(5), other.begin()).await.unwrap();
    }
}
