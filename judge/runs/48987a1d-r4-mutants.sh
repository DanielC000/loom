set -u
H=crates/loom-gateway/src/hook.rs
Q=crates/loom-gateway/src/hook_queue.rs
F=crates/loom-gateway/src/fleet.rs
A=crates/loom-gateway/src/api.rs
J=crates/loom-gateway/src/fastify_json.rs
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
  m session-never-evicts-its-own $Q 's#self.oldest_droppable(&event.session_id, &planned)#None#' hook_queue::tests
  m evicts-lifecycle-too $Q 's#e.session_id == session && !e.never_dropped()#e.session_id == session#' hook_queue::tests
  m never-drop-set-loses-subagentstop $Q '/^const NEVER_DROPPED/s#"SubagentStop"\]#"Zzz"]#' hook_queue::tests
  m eviction-takes-the-newest $Q 's#\.enumerate()\.position(#.enumerate().rposition(#' hook_queue::tests
  m eviction-reorders-survivors $Q 's#self.items.remove(index)?#self.items.swap_remove_back(index)?#' hook_queue::tests
  m queue-order-lifo $Q 's#self.state().take(0)#{ let mut s = self.state(); let last = s.items.len().checked_sub(1)?; s.take(last) }#' hook_queue::tests
  m session-quota-ignored $Q 's#own.count >= limits.per_session ||#false ||#' hook_queue::tests
  m session-bytes-ignored $Q 's#|| own.bytes + event.bytes > limits.session_bytes#|| false#' hook_queue::tests
  m global-bytes-ignored $Q 's#let bytes_full = bytes + event.bytes > limits.global_bytes;#let bytes_full = false;#' hook_queue::tests
  m capacity-ignored $Q 's#count < limits.capacity#true#' hook_queue::tests
  m global-overflow-takes-from-the-newcomers-session $Q 's#self.heaviest_with_droppable(&planned, bytes_full).and_then#Some(event.session_id.as_str()).and_then#' hook_queue::tests
  m byte-budget-picks-the-most-entries $Q 's#if by_bytes { (\*bytes, \*count) }#if false { (*bytes, *count) }#' hook_queue::tests
  m evicts-without-checking-it-makes-room $Q 's#let index = victim?;#let Some(index) = victim else { return Some(victims) };#' hook_queue::tests
  m planned-entry-not-marked $Q 's#planned\[index\] = true;#();#' hook_queue::tests
  m tie-ignores-the-other-measure $Q 's#(first, second, std::cmp::Reverse(\*id))#(first, 0, std::cmp::Reverse(*id))#' hook_queue::tests
  m tie-goes-to-the-larger-id $Q 's#(first, second, std::cmp::Reverse(\*id))#(first, second, *id)#' hook_queue::tests
  m never-dropped-not-stored $Q 's#Self { session_id, hook, bytes, never_dropped }#Self { session_id, hook, bytes, never_dropped: false }#' hook_queue::tests
  m watched-pre-tool-use-droppable $Q 's#Some("PreToolUse") => Self::watched_tool(hook),#Some("PreToolUse") => false,#' hook_queue::tests
  m watched-name-not-stripped-of-its-server $Q 's#let bare = if parts.len() >= 3 {#let bare = if false {#' hook_queue::tests
  m watched-list-loses-wake-cancel $Q 's#^    "wake_cancel",#    "zzz",#' hook_queue::tests
  m default-quota-1024 $Q 's#pub const PER_SESSION_QUOTA: usize = 256;#pub const PER_SESSION_QUOTA: usize = 1024;#' hook_queue::tests
  m overflow-log-ungated $Q 's#if self.overflow_may_be_logged(Instant::now()) {#if true {#' hook_queue::tests
  m drops-not-counted $Q 's#self.dropped.fetch_add(drops, Ordering::SeqCst);#();#' hook_queue::tests
  m refused-and-dropped-swapped $Q 's#let refused = event.never_dropped();#let refused = !event.never_dropped();#' hook_queue::tests
  m logged-session-not-truncated $Q 's#.take(LOGGED_SESSION_CHARS)#.take(usize::MAX)#' hook_queue::tests
  m discard-counts-the-wrong-hooks $Q 's#.filter(|e| e.never_dropped()).count()#.filter(|e| !e.never_dropped()).count()#' hook_queue::tests
  ;;
json)
  m proto-key-allowed $J 's#map.contains_key("__proto__")#false#' fastify_json::tests
  m constructor-prototype-allowed $J 's#|| map.get("constructor").and_then(Value::as_object).is_some_and(|c| c.contains_key("prototype"))#|| false#' fastify_json::tests
  m poison-walk-not-recursive $J 's#|| map.values().any(poisoned)#|| false#' fastify_json::tests
  m poison-walk-skips-arrays $J 's#Value::Array(items) => items.iter().any(poisoned),#Value::Array(_) => false,#' fastify_json::tests
  m poison-by-text-search $J 's#(!poisoned(&value)).then_some(value)#(!text.contains("\\"__proto__\\"")).then_some(value)#' fastify_json::tests
  m bom-not-skipped $J 's#^    let text = decoded.strip_prefix.*#    let text: \&str = \&decoded;#' fastify_json::tests
  m invalid-utf8-rejected $J 's#String::from_utf8_lossy(bytes)#Cow::Owned::<str>(String::from_utf8(bytes.to_vec()).unwrap_or_default())#' fastify_json::tests
  m lone-surrogate-kept $J 's#replace(i, i + 6, "\\\\uFFFD");#();#' fastify_json::tests
  m surrogate-pair-replaced $J 's#if unit < 0xDC00 \&\& low_follows {#if false {#' fastify_json::tests
  m lone-low-surrogate-kept $J 's#unit @ 0xD800..=0xDFFF#unit @ 0xD800..=0xDBFF#' fastify_json::tests
  m escape-context-ignored $J 's#_ => i += 2,#_ => i += 1,#' fastify_json::tests
  m malformed-number-rewritten $J 's#if is_json_number(token) \&\& #if #' fastify_json::tests
  m fraction-digits-optional $J 's#if end == at + 1 {#if false {#' fastify_json::tests
  m exponent-digits-optional $J 's#if end == start {#if false {#' fastify_json::tests
  m leading-zeros-allowed $J "s#Some(b'0') => at + 1,#Some(b'0') => skip_digits(bytes, at),#" fastify_json::tests
  m overflowing-number-kept $J 's#is_ok_and(f64::is_infinite)#is_ok_and(|_| false)#' fastify_json::tests
  m numbers-rewritten-inside-strings $J "s#(false, b'-' | b'0'..=b'9')#(_, b'-' | b'0'..=b'9')#" fastify_json::tests
  ;;
api)
  m body-refusal-keeps-the-connection $A 's#reply.headers_mut().insert(header::CONNECTION, HeaderValue::from_static("close"));#();#' tests
  m content-type-refusal-closes $A 's#let unsupported = || fastify_error(#let unsupported = || body_error(#' tests
  m content-length-mismatch-allowed $A 's#if declared && std::str#if false \&\& std::str#' tests
  m body-limit-raised $A 's#pub(crate) const BODY_LIMIT: usize = 1024 \* 1024;#pub(crate) const BODY_LIMIT: usize = 64 * 1024 * 1024;#' tests
  m text-plain-parsed-as-json $A 's#if media == "text/plain" {#if false {#' tests
  m missing-content-type-accepted $A 's#return if empty { Ok((Body::Empty, 0)) } else { Err(unsupported()) };#return Ok((Body::Empty, 0));#' tests
  m seed-refuses-a-body-that-is-no-object $A 's#let object = requested.as_object().unwrap_or(&none);#let Some(object) = requested.as_object() else { return StatusCode::BAD_REQUEST.into_response() };#' tests
  ;;
hook)
  m handler-hands-off-inline $H 's#state.hooks.submit(HookEvent::new(session.to_owned(), hook.clone(), bytes));#state.hooks.consumer.handle(HookEvent::new(session.to_owned(), hook.clone(), bytes));#' hook::tests
  m loopback-refusal-removed $H 's#peer.is_some_and(crate::guard::is_loopback_peer)#true#' hook::tests
  m unknown-peer-allowed $H 's#peer.is_some_and(crate::guard::is_loopback_peer)#peer.is_none_or(crate::guard::is_loopback_peer)#' hook::tests
  m unhealthy-never-signalled $H 's#self.consumer.unhealthy(&session_id);#let _ = \&session_id;#' hook::tests
  m token-check-skipped $H 's#if state.hooks.tokens.verify(session, token)#if true#' hook::tests
  m panic-not-caught $H 's#catch_unwind(AssertUnwindSafe(|| self.consumer.handle(event))).is_err()#{ self.consumer.handle(event); false }#' hook::tests
  m panics-not-counted $H 's#self.panics.fetch_add(1, Ordering::SeqCst);#();#' hook::tests
  m token-compared-with-an-equality-operator $H 's#presented.ct_eq(&expected).into()#presented == expected#' hook::tests
  m empty-tokens-match $H 's#if presented.is_empty() || expected.is_empty() {#if false {#' hook::tests
  m rejection-log-ungated $H 's#self.rejection_log.allow_key(REJECTION_LOG_KEY, now)#true#' hook::tests
  ;;
fleet)
  m cap-off-by-one $F 's#if clients.len() >= MAX_FLEET_CONNECTIONS#if clients.len() > MAX_FLEET_CONNECTIONS#' fleet::tests
  m no-hello $F 's#let _ = frames.send(hello);#drop(hello);#' fleet::tests
  m ceiling-not-strict $F 's#> MAX_FLEET_SOCKET_BUFFERED_BYTES {#>= MAX_FLEET_SOCKET_BUFFERED_BYTES {#' fleet::tests
  m broadcast-reaches-nobody $F 's#let frame: Arc<str> = message.to_string().into();#let frame: Arc<str> = message.to_string().into(); if true { return; }#' fleet::tests
  m subprotocol-not-echoed $F 's#\.protocols(\[GENERIC_SUBPROTOCOL\])##' fleet::tests
  m payload-cap-removed $F 's#\.max_message_size(WS_MAX_PAYLOAD_BYTES)##; s#\.max_frame_size(WS_MAX_PAYLOAD_BYTES)##' fleet::tests
  m payload-cap-lowered-to-1-mib $F 's#pub const WS_MAX_PAYLOAD_BYTES: usize = 8 \* 1024 \* 1024;#pub const WS_MAX_PAYLOAD_BYTES: usize = 1024 * 1024;#' fleet::tests
  m no-1009-close $F 's#let _ = socket.send(close_message(CLOSE_MESSAGE_TOO_BIG, "Max payload size exceeded")).await;#();#' fleet::tests
  m slow-signal-ignored $F 's#() = connection.slow.notified() => return close_slow(connection, socket, true).await,#() = std::future::pending::<()>() => return,#; s#() = connection.slow.notified() => None,#() = std::future::pending::<()>() => None,#' fleet::tests
  m head-answered-like-get $F 's#if method == Method::HEAD {#if false {#' fleet::tests
  m non-upgrade-is-a-400 $F 's#let Ok(upgrade) = upgrade else { return StatusCode::NOT_FOUND.into_response() };#let Ok(upgrade) = upgrade else { return StatusCode::BAD_REQUEST.into_response() };#' fleet::tests
  m binary-client-frame-not-read $F 's#Some(Ok(Message::Text(_) | Message::Binary(_))) => hub.frame_received(),#Some(Ok(Message::Text(_))) => hub.frame_received(),#' fleet::tests
  m slow-backlog-not-written $F 's#while let Ok(frame) = connection.frames.try_recv() {#if let Some(frame) = None::<Arc<str>> {#' fleet::tests
  m grace-timeout-removed $F 's#tokio::time::timeout(SLOW_SOCKET_TERMINATE_GRACE, closing)#tokio::time::timeout(Duration::from_secs(3600), closing)#' fleet::tests
  m grace-shortened-to-10-ms $F 's#SLOW_SOCKET_TERMINATE_GRACE: Duration = Duration::from_secs(3)#SLOW_SOCKET_TERMINATE_GRACE: Duration = Duration::from_millis(10)#' fleet::tests
  m upgrade-key-unchecked $F 's#if !value("sec-websocket-key").is_some_and(is_websocket_key) {#if false {#' fleet::tests
  m upgrade-key-tail-unchecked $F 's#key.ends_with("==") \&\&#true \&\&#' fleet::tests
  m upgrade-version-unchecked $F 's#} else if !value("sec-websocket-version").is_some_and(|v| matches!(v, "8" | "13")) {#} else if false {#' fleet::tests
  m upgrade-header-case-sensitive $F 's#if !upgrade.eq_ignore_ascii_case("websocket") {#if upgrade != "websocket" {#' fleet::tests
  m other-upgrade-header-passes $F 's#if !upgrade.eq_ignore_ascii_case("websocket") {#if false {#' fleet::tests
  m supported-versions-not-offered $F 's#Some("13, 8"))#None)#' fleet::tests
  m connection-tokens-not-split $F 's#.flat_map(|v| v.split(.,.))#.flat_map(|v| std::iter::once(v))#' fleet::tests
  ;;
esac
echo MUTANTS-DONE
