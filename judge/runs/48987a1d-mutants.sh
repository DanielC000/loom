set -u
H=crates/loom-gateway/src/hook.rs
F=crates/loom-gateway/src/fleet.rs
m() {
  name=$1; file=$2; expr=$3; filter=$4
  cp "$file" "$file.orig"
  sed -i "$expr" "$file"
  if cmp -s "$file" "$file.orig"; then echo "MUTANT $name: SED-NO-CHANGE"; return; fi
  out=$(nice cargo test -p loom-gateway --lib "$filter" 2>&1); rc=$?
  cp "$file.orig" "$file"; rm -f "$file.orig"
  compile=$(echo "$out" | grep -c '^error')
  failed=$(echo "$out" | grep -E '^test .* FAILED$' | sed 's/^test //; s/ \.\.\. FAILED//' | tr '\n' ',' | cut -c1-1200)
  echo "MUTANT $name rc=$rc compile-errors=$compile failing=[$failed]"
}
if [ "$1" = hook ] || [ "$1" = all2 ]; then
  [ "$1" = hook ] && m overflow-keeps-oldest-drops-newcomer $H 's#items.iter().position(|queued| !queued.never_dropped())#None::<usize>#' hook::tests
  [ "$1" = hook ] && m overflow-evicts-newest-droppable $H 's#items.iter().position(#items.iter().rposition(#' hook::tests
  [ "$1" = hook ] && m overflow-evicts-lifecycle-too $H 's#!queued.never_dropped()#true#' hook::tests
  m never-drop-set-loses-subagentstop $H '/^const NEVER_DROPPED/s#"SubagentStop"]#"Zzz"]#' hook::tests
  [ "$1" = hook ] && m eviction-reorders-survivors $H 's#items.remove(oldest)#items.swap_remove_back(oldest)#' hook::tests
  [ "$1" = hook ] && m queue-order-lifo $H 's#self.items().pop_front()#self.items().pop_back()#' hook::tests
  m handler-awaits-the-consumer $H 's#state.hooks.submit(HookEvent { session_id: session.to_owned(), hook: hook.clone() });#state.hooks.consumer.handle(HookEvent { session_id: session.to_owned(), hook: hook.clone() }).await;#' hook::tests
  [ "$1" = hook ] && m loopback-refusal-removed $H 's#peer.is_some_and(crate::guard::is_loopback_peer)#true#' hook::tests
  [ "$1" = hook ] && m unknown-peer-allowed $H 's#peer.is_some_and(crate::guard::is_loopback_peer)#peer.is_none_or(crate::guard::is_loopback_peer)#' hook::tests
  [ "$1" = hook ] && m unhealthy-never-signalled $H 's#self.consumer.unhealthy(&session_id);#let _ = \&session_id;#' hook::tests
  [ "$1" = hook ] && m token-check-skipped $H 's#if state.hooks.tokens.verify(session, token)#if true#' hook::tests
  [ "$1" = hook ] && m drops-not-counted $H 's#self.dropped.fetch_add(1, Ordering::SeqCst);#();#' hook::tests
fi
if [ "$1" = fleet ] || [ "$1" = all2 ]; then
  m cap-off-by-one $F 's#if clients.len() >= MAX_FLEET_CONNECTIONS#if clients.len() > MAX_FLEET_CONNECTIONS#' fleet::tests
  m no-hello $F 's#let _ = frames.send(hello);#drop(hello);#' fleet::tests
  m ceiling-not-strict $F 's#> MAX_FLEET_SOCKET_BUFFERED_BYTES {#>= MAX_FLEET_SOCKET_BUFFERED_BYTES {#' fleet::tests
  m subscription-cap-off-by-one $F 's#client.subscriptions.len() < MAX_EVENT_SUBSCRIPTIONS_PER_SOCKET#client.subscriptions.len() <= MAX_EVENT_SUBSCRIPTIONS_PER_SOCKET#' fleet::tests
  m broadcast-reaches-nobody $F 's#self.deliver(message, |_| true);#self.deliver(message, |_| false);#' fleet::tests
  m event-ignores-subscriptions $F 's#client.subscriptions.contains_key(manager_id));#true);#' fleet::tests
  m subprotocol-not-echoed $F 's#\.protocols(\[GENERIC_SUBPROTOCOL\])##' fleet::tests
  m payload-cap-removed $F 's#\.max_message_size(WS_MAX_PAYLOAD_BYTES)##; s#\.max_frame_size(WS_MAX_PAYLOAD_BYTES)##' fleet::tests
fi
echo MUTANTS-DONE
