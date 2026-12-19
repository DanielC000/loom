set -u
H=crates/loom-gateway/src/hook.rs
Q=crates/loom-gateway/src/hook_queue.rs
F=crates/loom-gateway/src/fleet.rs
A=crates/loom-gateway/src/api.rs
m() {
  name=$1; file=$2; expr=$3; filter=$4
  cp "$file" "$file.orig"
  sed -i "$expr" "$file"
  if cmp -s "$file" "$file.orig"; then echo "MUTANT $name: SED-NO-CHANGE"; rm -f "$file.orig"; return; fi
  out=$(nice cargo test -p loom-gateway --lib "$filter" 2>&1); rc=$?
  cp "$file.orig" "$file"; rm -f "$file.orig"
  built=$(echo "$out" | grep -c '^error\[\|^error: could not compile')
  failed=$(echo "$out" | grep -E '^test .* FAILED$' | sed 's/^test //; s/ \.\.\. FAILED//' | tr '\n' ',' | cut -c1-1500)
  echo "MUTANT $name rc=$rc did-not-compile=$built failing=[$failed]"
}
case "$1" in
queue)
  m session-never-evicts-its-own $Q 's#state.oldest_droppable(&event.session_id)#None#' hook_queue::tests
  m evicts-lifecycle-too $Q 's#&& !e.never_dropped())#\&\& true)#' hook_queue::tests
  m never-drop-set-loses-subagentstop $Q '/^const NEVER_DROPPED/s#"SubagentStop"\]#"Zzz"]#' hook_queue::tests
  m eviction-reorders-survivors $Q 's#self.items.remove(index)?#self.items.swap_remove_back(index)?#' hook_queue::tests
  m queue-order-lifo $Q 's#self.state().take(0)#{ let mut s = self.state(); let last = s.items.len().checked_sub(1)?; s.take(last) }#' hook_queue::tests
  m session-quota-ignored $Q 's#own.count >= limits.per_session ||#false ||#' hook_queue::tests
  m session-bytes-ignored $Q 's#|| own.bytes + event.bytes > limits.session_bytes#|| false#' hook_queue::tests
  m global-bytes-ignored $Q 's#|| state.bytes + event.bytes > limits.global_bytes#|| false#' hook_queue::tests
  m global-overflow-takes-from-the-newcomers-session $Q 's#state.busiest_with_droppable().map(str::to_owned)#Some(event.session_id.clone())#' hook_queue::tests
  m drops-not-counted $Q 's#self.dropped.fetch_add(drops, Ordering::SeqCst);#();#' hook_queue::tests
  m refused-and-dropped-swapped $Q 's#let refused = event.never_dropped();#let refused = !event.never_dropped();#' hook_queue::tests
  m logged-session-not-truncated $Q 's#.take(LOGGED_SESSION_CHARS)#.take(usize::MAX)#' hook_queue::tests
  m discard-counts-the-wrong-hooks $Q 's#.filter(|e| e.never_dropped()).count()#.filter(|e| !e.never_dropped()).count()#' hook_queue::tests
  ;;
hook)
  m handler-hands-off-inline $H 's#state.hooks.submit(HookEvent { session_id: session.to_owned(), hook: hook.clone(), bytes });#state.hooks.consumer.handle(HookEvent { session_id: session.to_owned(), hook: hook.clone(), bytes });#' hook::tests
  m loopback-refusal-removed $H 's#peer.is_some_and(crate::guard::is_loopback_peer)#true#' hook::tests
  m unknown-peer-allowed $H 's#peer.is_some_and(crate::guard::is_loopback_peer)#peer.is_none_or(crate::guard::is_loopback_peer)#' hook::tests
  m unhealthy-never-signalled $H 's#self.consumer.unhealthy(&session_id);#let _ = \&session_id;#' hook::tests
  m token-check-skipped $H 's#if state.hooks.tokens.verify(session, token)#if true#' hook::tests
  m panic-not-caught $H 's#catch_unwind(AssertUnwindSafe(|| self.consumer.handle(event))).is_err()#{ self.consumer.handle(event); false }#' hook::tests
  m panics-not-counted $H 's#self.panics.fetch_add(1, Ordering::SeqCst);#();#' hook::tests
  m token-compared-with-an-equality-operator $H 's#presented.ct_eq(&expected).into()#presented == expected#' hook::tests
  m empty-tokens-match $H 's#if presented.is_empty() || expected.is_empty() {#if false {#' hook::tests
  m rejection-log-ungated $H 's#self.rejection_log.allow_key(REJECTION_LOG_KEY, now)#true#' hook::tests
  m body-limit-raised $A 's#pub(crate) const BODY_LIMIT: usize = 1024 \* 1024;#pub(crate) const BODY_LIMIT: usize = 64 * 1024 * 1024;#' hook::tests
  m text-plain-parsed-as-json $A 's#if media == "text/plain" {#if false {#' hook::tests
  m missing-content-type-accepted $A 's#return if empty { Ok((Body::Empty, 0)) } else { Err(unsupported()) };#return Ok((Body::Empty, 0));#' hook::tests
  m proto-key-allowed $A 's#if text.contains("\\"__proto__\\"") {#if false {#' hook::tests
  ;;
fleet)
  m cap-off-by-one $F 's#if clients.len() >= MAX_FLEET_CONNECTIONS#if clients.len() > MAX_FLEET_CONNECTIONS#' fleet::tests
  m no-hello $F 's#let _ = frames.send(hello);#drop(hello);#' fleet::tests
  m ceiling-not-strict $F 's#> MAX_FLEET_SOCKET_BUFFERED_BYTES {#>= MAX_FLEET_SOCKET_BUFFERED_BYTES {#' fleet::tests
  m subscription-cap-off-by-one $F 's#client.subscriptions.len() < MAX_EVENT_SUBSCRIPTIONS_PER_SOCKET#client.subscriptions.len() <= MAX_EVENT_SUBSCRIPTIONS_PER_SOCKET#' fleet::tests
  m broadcast-reaches-nobody $F 's#let frame: Arc<str> = message.to_string().into();#let frame: Arc<str> = message.to_string().into(); if true { return; }#' fleet::tests
  m broadcast-filters-by-subscription $F 's#for (id, client) in clients.iter() {#for (id, client) in clients.iter().filter(|(_, c)| !c.subscriptions.is_empty()) {#' fleet::tests
  m subprotocol-not-echoed $F 's#\.protocols(\[GENERIC_SUBPROTOCOL\])##' fleet::tests
  m payload-cap-removed $F 's#\.max_message_size(WS_MAX_PAYLOAD_BYTES)##; s#\.max_frame_size(WS_MAX_PAYLOAD_BYTES)##' fleet::tests
  m payload-cap-lowered-to-1-mib $F 's#pub const WS_MAX_PAYLOAD_BYTES: usize = 8 \* 1024 \* 1024;#pub const WS_MAX_PAYLOAD_BYTES: usize = 1024 * 1024;#' fleet::tests
  m no-1009-close $F 's#let _ = socket.send(close_message(CLOSE_MESSAGE_TOO_BIG, "Max payload size exceeded")).await;#();#' fleet::tests
  m slow-signal-ignored $F 's#() = connection.slow.notified() => return close_slow(connection, socket, true).await,#() = std::future::pending::<()>() => return,#; s#() = connection.slow.notified() => None,#() = std::future::pending::<()>() => None,#' fleet::tests
  m head-answered-like-get $F 's#if method == Method::HEAD {#if false {#' fleet::tests
  m non-upgrade-is-a-400 $F 's#let Ok(upgrade) = upgrade else { return StatusCode::NOT_FOUND.into_response() };#let Ok(upgrade) = upgrade else { return StatusCode::BAD_REQUEST.into_response() };#' fleet::tests
  ;;
again)
  m session-bytes-ignored $Q 's#|| own.bytes + event.bytes > limits.session_bytes#|| false#' hook_queue::tests
  m discard-counts-the-wrong-hooks $Q 's#.filter(|e| e.never_dropped()).count()#.filter(|e| !e.never_dropped()).count()#' hook_queue::tests
  m body-limit-raised $A 's#pub(crate) const BODY_LIMIT: usize = 1024 \* 1024;#pub(crate) const BODY_LIMIT: usize = 64 * 1024 * 1024;#' hook::tests
  m slow-signal-ignored $F 's#() = connection.slow.notified() => return close_slow(connection, socket, true).await,#() = std::future::pending::<()>() => return,#; s#() = connection.slow.notified() => None,#() = std::future::pending::<()>() => None,#' fleet::tests
  ;;
esac
echo MUTANTS-DONE
